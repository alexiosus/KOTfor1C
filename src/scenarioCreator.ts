import { kotWorkspace, kotWindow, hasKotInteraction } from './kotInteraction';
import { permitsNativeScenario, projectFormat, projectFormatRoot, assertProjectFormatUnchanged, assertProjectFormat3 } from './projectFormat';
﻿import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'node:fs/promises';
import { getTranslator } from './localization';
import { v4 as uuidv4 } from 'uuid';
import { YamlParametersManager } from './yamlParametersManager';
import { scanWorkspaceForScenarioCatalog } from './workspaceScanner';
import { applyPreferredStepKeyword, getConfiguredScenarioLanguage, ScenarioLanguage } from './gherkinLanguage';
import { isScenarioYamlFile, isTestSettingsYamlFile, isProcessTestSettingsYamlFile } from './yamlValidator';
import { getScenarioScanRootPath } from './scenarioScanRoot';
import {
    canUseEtalonBaseDtFileAsDefaultUri,
    EtalonBaseDefinition,
    EtalonBaseUserProfile,
    findEtalonBaseByIdOrName,
    getConfiguredModelDbSettingsValue,
    getDefaultModelDbSettingsValue,
    loadEtalonBasesFromFile,
    resolveEtalonBasesFilePath,
    saveEtalonBasesToFile
} from './etalonBases';
import {
    buildYamlHeaderFieldLine,
    findScenarioHeaderFieldLines,
    findTestSettingsFieldLines,
    parseYamlSectionFieldValues
} from './yamlHeaderFields';
import { isScenarioYamlUri } from './yamlValidator';
import { validateScenarioCategoryValue } from './scenarioCategory';
import { resolveMainScenarioGroupSeed } from './scenarioCreationSeed';
import { projectLibraryEnvironment, registerCreatedProjectScenario } from './projectLibraryIntegration';
import { loadProjectLibraryGroups, resolveProjectLibraryRoot } from './projectLibraryMetadata';
import { promptForNewTestCode } from './testNumbering';
import { promptForCreationProperty, applyCreationResponsible } from './scenarioCreationProperties';
import { splitLegacySpprScenario, type SpprScenarioFormat } from './spprScenarioFormat';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

type ScenarioIndex = {
    names: Set<string>;
    codes: Set<string>;
    mainScenarioGroups: Set<string>;
};

type ScenarioIndexCacheEntry = {
    workspaceRoot: string;
    loadedAt: number;
    index: ScenarioIndex;
};

type ConfiguredSystemFunction = {
    name: string;
    uid: string;
};

type NewScenarioDefaults = {
    project: string;
    allowCrossFunctionUsage: boolean;
    userProfile: string;
    reportLevel1: string;
    mainReportLevel2: string;
    nestedReportLevel2: string;
    systemFunctions: ConfiguredSystemFunction[];
};

type ScenarioHeaderValues = {
    responsible?: string;
    project: string;
    systemFunctionName: string;
    systemFunctionUid: string;
    allowCrossFunctionUsage: boolean;
    userProfile: string;
    reportLevel1: string;
    reportLevel2: string;
};

type PromptForSystemFunctionOptions = {
    forcePicker?: boolean;
    placeHolder?: string;
};

export interface CreateNestedScenarioOptions {
    readonly existingCategories?: readonly string[];
    readonly format?: SpprScenarioFormat;
}

type ScenarioCategoryQuickPickItem = vscode.QuickPickItem & (
    | { entryKind: 'category'; category: string }
    | { entryKind: 'create' }
    | { entryKind: 'none' }
);

type SelectedEtalonBaseValues = {
    baseName: string;
    baseId: string;
    userProfile: string;
};

type ResolvedEtalonBasesState = {
    workspaceRootPath: string;
    configuredPath: string;
    resolvedPath: string;
    bases: EtalonBaseDefinition[];
};

type SystemFunctionQuickPickItem = vscode.QuickPickItem & (
    | { entryKind: 'systemFunction'; uid: string }
    | { entryKind: 'add' }
);

type EtalonProfileQuickPickItem = vscode.QuickPickItem & (
    | { entryKind: 'profile'; profileName: string }
    | { entryKind: 'add' }
);

type EtalonBaseQuickPickItem = vscode.QuickPickItem & (
    | { entryKind: 'base'; databaseId: string }
    | { entryKind: 'add' }
    | { entryKind: 'import' }
    | { entryKind: 'export' }
    | { entryKind: 'openCurrent' }
);

async function promptForScenarioFormat(config: vscode.WorkspaceConfiguration, seed?: unknown, resource?: vscode.Uri): Promise<SpprScenarioFormat | undefined> {
    if (resource && !permitsNativeScenario(resource.fsPath)) { return 'legacy'; }
    const explicit = seed && typeof seed === 'object' ? (seed as { format?: unknown }).format : undefined;
    if (explicit === 'legacy' || explicit === 'native') { return explicit; }
    const preferred = config.get<string>('newScenarioDefaults.format', 'native');
    const items = [
        { label: 'scen.yaml', description: vscode.l10n.t('SPPR metadata and script in one YAML file'), value: 'legacy' as const },
        { label: 'meta.yaml + scen.feature', description: vscode.l10n.t('SPPR metadata and original script in separate files'), value: 'native' as const }
    ];
    if (preferred === 'native') { items.reverse(); }
    return (await kotUi.showQuickPick(items, { title: vscode.l10n.t('SPPR scenario file format'), ignoreFocusOut: true }))?.value;
}

async function writeCreatedScenario(uri: vscode.Uri, legacySource: string, format: SpprScenarioFormat): Promise<string> {
    if(format==='native'){assertProjectFormat3(projectFormatRoot(uri.fsPath));}
    const native = format === 'native' ? splitLegacySpprScenario(legacySource) : undefined;
    const metadata = native?.metadata ?? legacySource;
    await vscode.workspace.fs.writeFile(uri, Buffer.from(metadata, 'utf8'));
    if (native) { await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(uri, '..', 'scen.feature'), Buffer.from(native.script, 'utf8')); }
    return metadata;
}

const SCENARIO_INDEX_CACHE_TTL_MS = 60_000;
let scenarioIndexCache: ScenarioIndexCacheEntry | null = null;

const GUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_SYSTEM_FUNCTION: ConfiguredSystemFunction = {
    name: 'Drive automation testing',
    uid: '98999f57-13dc-11e8-aed1-005056a5c4e8'
};

const DEFAULT_NEW_SCENARIO_DEFAULTS: NewScenarioDefaults = {
    project: 'Drive',
    allowCrossFunctionUsage: true,
    userProfile: 'Administrator',
    reportLevel1: 'Drive',
    mainReportLevel2: 'Parent',
    nestedReportLevel2: 'Tests',
    systemFunctions: [DEFAULT_SYSTEM_FUNCTION]
};

const DRIVE_MAIN_SCENARIO_BLOCK = [
    '    And I set "TestClientAlias_Placeholder" synonym to the current TestClient',
    '',
    '    And I refill TestClient connections table',
    '',
    '    And I save key parameters from pipeline and initialize main variables',
    '',
    '    And I click Infobase was transferred button',
    '',
    '    And I get main constant values',
    '',
    '    # Include scenarios here',
    '',
    '    And I close TestClient main window'
].join('\n');

function getConfiguredNonEmptyString(
    config: vscode.WorkspaceConfiguration,
    key: string,
    fallback: string
): string {
    const configuredValue = config.get<string>(key);
    if (typeof configuredValue !== 'string') {
        return fallback;
    }

    const trimmedValue = configuredValue.trim();
    return trimmedValue.length > 0 ? trimmedValue : fallback;
}

function escapeYamlDoubleQuotedString(value: string): string {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
}

function replaceAllLiteral(text: string, search: string, replacement: string): string {
    return text.split(search).join(replacement);
}

function applyTemplateReplacements(templateContent: string, replacements: Record<string, string>): string {
    let result = templateContent;
    const orderedReplacements = Object.entries(replacements)
        .sort(([leftPlaceholder], [rightPlaceholder]) => rightPlaceholder.length - leftPlaceholder.length);
    for (const [placeholder, replacement] of orderedReplacements) {
        result = replaceAllLiteral(result, placeholder, replacement);
    }
    return result;
}

function formatScenarioHeaderBoolean(value: boolean): string {
    return value ? 'Да' : 'Нет';
}

function normalizeGuid(value: string): string {
    return value.trim().toLowerCase();
}

export function getConfiguredSystemFunctions(config: vscode.WorkspaceConfiguration): ConfiguredSystemFunction[] {
    const configuredSystemFunctions = config.get<Array<{ name?: string; uid?: string }>>('newScenarioDefaults.systemFunctions') || [];
    const uniqueFunctionsByUid = new Map<string, ConfiguredSystemFunction>();

    for (const entry of configuredSystemFunctions) {
        const name = typeof entry?.name === 'string' ? entry.name.trim() : '';
        const rawUid = typeof entry?.uid === 'string' ? entry.uid.trim() : '';
        if (!name || !GUID_REGEX.test(rawUid)) {
            continue;
        }

        const normalizedUid = normalizeGuid(rawUid);
        if (!uniqueFunctionsByUid.has(normalizedUid)) {
            uniqueFunctionsByUid.set(normalizedUid, {
                name,
                uid: normalizedUid
            });
        }
    }

    if (uniqueFunctionsByUid.size > 0) {
        return Array.from(uniqueFunctionsByUid.values());
    }

    const legacySystemFunctionName = getConfiguredNonEmptyString(
        config,
        'newScenarioDefaults.systemFunctionName',
        DEFAULT_SYSTEM_FUNCTION.name
    );
    const legacySystemFunctionUidRaw = getConfiguredNonEmptyString(
        config,
        'newScenarioDefaults.systemFunctionUid',
        DEFAULT_SYSTEM_FUNCTION.uid
    );

    return [{
        name: legacySystemFunctionName,
        uid: GUID_REGEX.test(legacySystemFunctionUidRaw)
            ? normalizeGuid(legacySystemFunctionUidRaw)
            : DEFAULT_SYSTEM_FUNCTION.uid
    }];
}

export function getNewScenarioDefaults(config: vscode.WorkspaceConfiguration): NewScenarioDefaults {
    const systemFunctions = getConfiguredSystemFunctions(config);

    return {
        project: getConfiguredNonEmptyString(
            config,
            'newScenarioDefaults.project',
            DEFAULT_NEW_SCENARIO_DEFAULTS.project
        ),
        allowCrossFunctionUsage: config.get<boolean>(
            'newScenarioDefaults.allowCrossFunctionUsage',
            DEFAULT_NEW_SCENARIO_DEFAULTS.allowCrossFunctionUsage
        ),
        userProfile: getConfiguredNonEmptyString(
            config,
            'newScenarioDefaults.userProfile',
            DEFAULT_NEW_SCENARIO_DEFAULTS.userProfile
        ),
        reportLevel1: getConfiguredNonEmptyString(
            config,
            'newScenarioDefaults.reportLevel1',
            DEFAULT_NEW_SCENARIO_DEFAULTS.reportLevel1
        ),
        mainReportLevel2: getConfiguredNonEmptyString(
            config,
            'newScenarioDefaults.mainReportLevel2',
            DEFAULT_NEW_SCENARIO_DEFAULTS.mainReportLevel2
        ),
        nestedReportLevel2: getConfiguredNonEmptyString(
            config,
            'newScenarioDefaults.nestedReportLevel2',
            DEFAULT_NEW_SCENARIO_DEFAULTS.nestedReportLevel2
        ),
        systemFunctions
    };
}

function applyManagedScenarioHeaderDefaults(
    templateContent: string,
    headerValues: ScenarioHeaderValues
): string {
    return applyTemplateReplacements(templateContent, {
        Project_Placeholder: escapeYamlDoubleQuotedString(headerValues.project),
        SystemFunctionName_Placeholder: escapeYamlDoubleQuotedString(headerValues.systemFunctionName),
        AllowCrossFunctionUsage_Placeholder: escapeYamlDoubleQuotedString(
            formatScenarioHeaderBoolean(headerValues.allowCrossFunctionUsage)
        ),
        SystemFunctionUid_Placeholder: escapeYamlDoubleQuotedString(headerValues.systemFunctionUid),
        UserProfile_Placeholder: escapeYamlDoubleQuotedString(headerValues.userProfile),
        ReportLevel1_Placeholder: escapeYamlDoubleQuotedString(headerValues.reportLevel1),
        ReportLevel2_Placeholder: escapeYamlDoubleQuotedString(headerValues.reportLevel2)
    });
}

function getDefaultSystemFunction(defaults: NewScenarioDefaults): ConfiguredSystemFunction {
    const first = defaults.systemFunctions[0];
    if (!first) { throw new Error('Add a system function to the project catalog before creating a scenario.'); }
    return first;
}

export async function getProjectScenarioDefaults(target: vscode.Uri): Promise<NewScenarioDefaults> {
    const defaults = getNewScenarioDefaults(workspaceSettings.getConfiguration('kotTestToolkit', target));
    const { loadProjectSystemFunctions } = await import('./projectSystemFunctions.js');
    return { ...defaults, systemFunctions: await loadProjectSystemFunctions(target, defaults.systemFunctions) };
}

async function promptForRequiredString(
    prompt: string,
    value: string,
    validationMessage: string,
    placeHolder?: string
): Promise<string | undefined> {
    const result = await kotUi.showInputBox({
        prompt,
        value,
        placeHolder,
        ignoreFocusOut: true,
        validateInput: currentValue => currentValue?.trim() ? null : validationMessage
    });

    return result === undefined ? undefined : result.trim();
}

async function promptForSystemFunction(
    t: (message: string, ...args: string[]) => string,
    defaults: NewScenarioDefaults,
    options?: PromptForSystemFunctionOptions
): Promise<ConfiguredSystemFunction | undefined> {
    const shouldShowPicker = options?.forcePicker || defaults.systemFunctions.length > 1;
    if (!shouldShowPicker) {
        return getDefaultSystemFunction(defaults);
    }

    const defaultSystemFunction = getDefaultSystemFunction(defaults);
    const sortedFunctions = [
        defaultSystemFunction,
        ...defaults.systemFunctions.filter(systemFunction => systemFunction.uid !== defaultSystemFunction.uid)
    ];

    const pickedFunction = await kotUi.showQuickPick(
        sortedFunctions.map(systemFunction => ({
            label: systemFunction.name,
            description: systemFunction.uid,
            detail: systemFunction.uid === defaultSystemFunction.uid ? t('Default') : undefined,
            systemFunction
        })),
        {
            placeHolder: options?.placeHolder || t('Select system function for the new scenario'),
            title: t('System function'),
            ignoreFocusOut: true
        }
    );

    return pickedFunction?.systemFunction;
}

async function promptForMainScenarioGroup(
    t: (message: string, ...args: string[]) => string,
    existingGroups: Set<string>
): Promise<string | undefined> {
    const normalizedGroups = Array.from(existingGroups)
        .map(group => group.trim())
        .filter(group => group.length > 0)
        .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }));

    if (normalizedGroups.length === 0) {
        return '';
    }

    type GroupQuickPickItem = vscode.QuickPickItem & { groupName: string };

    if (hasKotInteraction?.()) {
        const picked = await kotUi.showQuickPick([{ label: t('Ungrouped'), groupName: '' },
            ...normalizedGroups.map(groupName => ({ label: groupName, groupName })), { label: t('New group'), groupName: undefined }],
        { title: t('Main scenario group'), ignoreFocusOut: true });
        if (!picked) { return undefined; }
        return picked.groupName ?? (await kotUi.showInputBox({ title: t('New group'), ignoreFocusOut: true,
            validateInput: value => value.trim() ? undefined : t('Group name cannot be empty.') }))?.trim();
    }

    return new Promise<string | undefined>(resolve => {
        const quickPick = vscode.window.createQuickPick<GroupQuickPickItem>();
        let settled = false;

        const finish = (value: string | undefined) => {
            if (settled) {
                return;
            }
            settled = true;
            quickPick.dispose();
            resolve(value);
        };

        const updateItems = () => {
            const inputValue = quickPick.value.trim();
            const lowerInputValue = inputValue.toLocaleLowerCase();
            const groupItems = normalizedGroups
                .filter(group => !lowerInputValue || group.toLocaleLowerCase().includes(lowerInputValue))
                .map<GroupQuickPickItem>(group => ({
                    label: group,
                    groupName: group
                }));

            if (!lowerInputValue || t('Ungrouped').toLocaleLowerCase().includes(lowerInputValue)) {
                groupItems.unshift({ label: t('Ungrouped'), groupName: '' });
            }

            const exactMatchExists = normalizedGroups.some(group => group.toLocaleLowerCase() === lowerInputValue);
            if (inputValue && !exactMatchExists) {
                groupItems.unshift({
                    label: t('Create group "{0}"', inputValue),
                    description: t('Use entered text as a new group.'),
                    groupName: inputValue,
                    alwaysShow: true
                });
            }

            quickPick.items = groupItems;
        };

        quickPick.title = t('Main scenario group');
        quickPick.placeholder = t('Select an existing group or type a new one');
        quickPick.ignoreFocusOut = true;
        quickPick.matchOnDescription = true;
        quickPick.onDidChangeValue(updateItems);
        quickPick.onDidAccept(() => {
            const selectedItem = quickPick.selectedItems[0] || quickPick.activeItems[0];
            const groupName = (selectedItem?.groupName ?? quickPick.value).trim();
            if (!groupName && !selectedItem) {
                void kotUi.showWarningMessage(t('Group name cannot be empty.'));
                return;
            }
            finish(groupName);
        });
        quickPick.onDidHide(() => finish(undefined));

        updateItems();
        quickPick.show();
    });
}

export async function promptForSystemFunctionName(
    t: (message: string, ...args: string[]) => string,
    initialValue: string = ''
): Promise<string | undefined> {
    return promptForRequiredString(
        t('Enter system function name'),
        initialValue,
        t('System function name cannot be empty')
    );
}

async function promptForSystemFunctionUid(
    t: (message: string, ...args: string[]) => string,
    initialValue: string = ''
): Promise<string | undefined> {
    const uid = await kotUi.showInputBox({
        prompt: t('Enter system function UID'),
        value: initialValue,
        ignoreFocusOut: true,
        validateInput: currentValue => {
            const trimmedValue = currentValue?.trim() || '';
            if (!trimmedValue) {
                return t('System function UID cannot be empty');
            }
            return GUID_REGEX.test(trimmedValue)
                ? null
                : t('System function UID must be a valid GUID');
        }
    });

    return uid === undefined ? undefined : normalizeGuid(uid);
}

function findSystemFunctionIndexByUid(systemFunctions: ConfiguredSystemFunction[], uid: string): number {
    return systemFunctions.findIndex(systemFunction => systemFunction.uid === uid);
}

function generateUniqueSystemFunctionUid(systemFunctions: ConfiguredSystemFunction[]): string {
    let generatedUid = normalizeGuid(uuidv4());
    while (findSystemFunctionIndexByUid(systemFunctions, generatedUid) !== -1) {
        generatedUid = normalizeGuid(uuidv4());
    }
    return generatedUid;
}

function getWorkspaceRootPathOrThrow(t: (message: string, ...args: string[]) => string): string {
    const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!workspaceRootPath) {
        throw new Error(t('No workspace folder is open.'));
    }

    return workspaceRootPath;
}

async function loadResolvedEtalonBasesState(
    context: vscode.ExtensionContext,
    t: (message: string, ...args: string[]) => string,
    owningWorkspaceRootPath?: string
): Promise<ResolvedEtalonBasesState> {
    const workspaceRootPath = owningWorkspaceRootPath ?? getWorkspaceRootPathOrThrow(t);
    const yamlParametersManager = YamlParametersManager.getInstance(context);
    const parameters = await yamlParametersManager.loadParameters();
    const configuredPath = getConfiguredModelDbSettingsValue(parameters);
    const resolvedPath = resolveEtalonBasesFilePath(workspaceRootPath, configuredPath);
    const bases = await loadEtalonBasesFromFile(resolvedPath);

    return {
        workspaceRootPath,
        configuredPath,
        resolvedPath,
        bases
    };
}

async function promptForEtalonBaseName(
    t: (message: string, ...args: string[]) => string,
    initialValue: string
): Promise<string | undefined> {
    return promptForRequiredString(
        t('Enter reference infobase name'),
        initialValue,
        t('Reference infobase name cannot be empty')
    );
}

async function promptForEtalonBaseId(
    t: (message: string, ...args: string[]) => string,
    initialValue: string
): Promise<string | undefined> {
    return promptForRequiredString(
        t('Enter reference infobase identifier'),
        initialValue,
        t('Reference infobase identifier cannot be empty')
    );
}

async function promptForEtalonBaseUserProfile(
    t: (message: string, ...args: string[]) => string,
    initialValue: string
): Promise<string | undefined> {
    return promptForRequiredString(
        t('Enter user profile for the test'),
        initialValue,
        t('User profile cannot be empty')
    );
}

async function pickEtalonBase(
    t: (message: string, ...args: string[]) => string,
    bases: EtalonBaseDefinition[],
    placeHolder: string,
    preferredIdentifierOrName?: string
): Promise<EtalonBaseDefinition | undefined> {
    if (bases.length === 0) {
        return undefined;
    }

    const normalizedPreferredValue = String(preferredIdentifierOrName ?? '').trim().toLocaleLowerCase();
    const sortedBases = normalizedPreferredValue
        ? [
            ...bases.filter(base =>
                base.databaseId.trim().toLocaleLowerCase() === normalizedPreferredValue
                || base.name.trim().toLocaleLowerCase() === normalizedPreferredValue
            ),
            ...bases.filter(base =>
                base.databaseId.trim().toLocaleLowerCase() !== normalizedPreferredValue
                && base.name.trim().toLocaleLowerCase() !== normalizedPreferredValue
            )
        ]
        : bases;

    const pickedBase = await kotUi.showQuickPick(
        sortedBases.map(base => ({
            label: base.name || base.databaseId,
            description: base.databaseId,
            detail: base.dtFilePath || undefined,
            base
        })),
        {
            title: t('Reference infobase'),
            placeHolder,
            ignoreFocusOut: true
        }
    );

    return pickedBase?.base;
}

async function pickEtalonBaseUserProfile(
    t: (message: string, ...args: string[]) => string,
    base: EtalonBaseDefinition,
    defaultProfileName: string,
    placeHolder: string
): Promise<string | undefined> {
    if (base.userProfiles.length === 0) {
        return promptForEtalonBaseUserProfile(t, defaultProfileName);
    }

    const normalizedDefaultProfileName = defaultProfileName.trim().toLocaleLowerCase();
    const sortedProfiles = [
        ...base.userProfiles.filter(profile => profile.profileName.trim().toLocaleLowerCase() === normalizedDefaultProfileName),
        ...base.userProfiles.filter(profile => profile.profileName.trim().toLocaleLowerCase() !== normalizedDefaultProfileName)
    ];
    const pickedProfile = await kotUi.showQuickPick(
        sortedProfiles.map(profile => ({
            label: profile.profileName,
            description: profile.login || undefined,
            detail: profile.profileName.trim().toLocaleLowerCase() === normalizedDefaultProfileName
                ? t('Default')
                : undefined,
            profile
        })),
        {
            title: t('Test user profile'),
            placeHolder,
            ignoreFocusOut: true
        }
    );

    if (pickedProfile) {
        return pickedProfile.profile.profileName;
    }

    return undefined;
}

export async function promptForSelectedEtalonBaseValues(
    t: (message: string, ...args: string[]) => string,
    context: vscode.ExtensionContext,
    defaultUserProfile: string,
    owningWorkspaceRootPath?: string
): Promise<SelectedEtalonBaseValues | undefined> {
    let etalonBasesState = await loadResolvedEtalonBasesState(context, t, owningWorkspaceRootPath);
    while (true) {
        if (etalonBasesState.bases.length > 0) {
            const selectedBase = await pickEtalonBase(
                t,
                etalonBasesState.bases,
                t('Select reference infobase for test.yaml')
            );
            if (!selectedBase) {
                return undefined;
            }

            const selectedProfileName = await pickEtalonBaseUserProfile(
                t,
                selectedBase,
                defaultUserProfile,
                t('Select user profile for reference infobase "{0}"', selectedBase.name || selectedBase.databaseId)
            );
            if (selectedProfileName === undefined) {
                return undefined;
            }

            return {
                baseName: selectedBase.name || selectedBase.databaseId,
                baseId: selectedBase.databaseId,
                userProfile: selectedProfileName
            };
        }

        const fallbackAction = await kotUi.showQuickPick(
            [
                {
                    label: t('Manage reference infobases'),
                    detail: t('Create or import bases.yaml entries first.'),
                    action: 'manage' as const
                },
                {
                    label: t('Enter manually'),
                    detail: t('Fill ЭталоннаяБазаИмя, ИдентификаторБазы and ПрофильПользователя manually.'),
                    action: 'manual' as const
                }
            ],
            {
                title: t('Reference infobases'),
                placeHolder: t('ModelDBSettings file "{0}" does not contain reference infobases yet.', etalonBasesState.configuredPath || getDefaultModelDbSettingsValue()),
                ignoreFocusOut: true
            }
        );

        if (!fallbackAction) {
            return undefined;
        }

        if (fallbackAction.action === 'manage') {
            await handleManageEtalonBases(context, owningWorkspaceRootPath);
            etalonBasesState = await loadResolvedEtalonBasesState(context, t, owningWorkspaceRootPath);
            continue;
        }

        const baseName = await promptForEtalonBaseName(t, 'EtalonDrive');
        if (baseName === undefined) {
            return undefined;
        }

        const baseId = await promptForEtalonBaseId(t, baseName);
        if (baseId === undefined) {
            return undefined;
        }

        const userProfile = await promptForEtalonBaseUserProfile(t, defaultUserProfile);
        if (userProfile === undefined) {
            return undefined;
        }

        return {
            baseName,
            baseId,
            userProfile
        };
    }
}

async function promptForEtalonBaseChoice(
    t: (message: string, ...args: string[]) => string,
    context: vscode.ExtensionContext,
    currentBaseName: string,
    currentBaseId: string
): Promise<Pick<SelectedEtalonBaseValues, 'baseName' | 'baseId'> | undefined> {
    let etalonBasesState = await loadResolvedEtalonBasesState(context, t);
    const preferredBaseKey = currentBaseId.trim() || currentBaseName.trim();

    while (true) {
        if (etalonBasesState.bases.length > 0) {
            const selectedBase = await pickEtalonBase(
                t,
                etalonBasesState.bases,
                t('Select reference infobase for test.yaml'),
                preferredBaseKey
            );
            if (!selectedBase) {
                return undefined;
            }

            return {
                baseName: selectedBase.name || selectedBase.databaseId,
                baseId: selectedBase.databaseId
            };
        }

        const fallbackAction = await kotUi.showQuickPick(
            [
                {
                    label: t('Manage reference infobases'),
                    detail: t('Create or import bases.yaml entries first.'),
                    action: 'manage' as const
                },
                {
                    label: t('Enter manually'),
                    detail: t('Fill ЭталоннаяБазаИмя and ИдентификаторБазы manually.'),
                    action: 'manual' as const
                }
            ],
            {
                title: t('Reference infobases'),
                placeHolder: t('ModelDBSettings file "{0}" does not contain reference infobases yet.', etalonBasesState.configuredPath || getDefaultModelDbSettingsValue()),
                ignoreFocusOut: true
            }
        );

        if (!fallbackAction) {
            return undefined;
        }

        if (fallbackAction.action === 'manage') {
            await handleManageEtalonBases(context);
            etalonBasesState = await loadResolvedEtalonBasesState(context, t);
            continue;
        }

        const baseName = await promptForEtalonBaseName(t, currentBaseName || 'EtalonDrive');
        if (baseName === undefined) {
            return undefined;
        }

        const baseId = await promptForEtalonBaseId(t, currentBaseId || baseName);
        if (baseId === undefined) {
            return undefined;
        }

        return {
            baseName,
            baseId
        };
    }
}

export async function handleChangeScenarioSystemFunctionFromEditor(context: vscode.ExtensionContext): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
        kotUi.showWarningMessage(t('No active editor.'));
        return;
    }

    const document = editor.document;
    if (!isScenarioYamlFile(document)) {
        kotUi.showWarningMessage(t('Open a scenario YAML file to change system function.'));
        return;
    }

    const fieldLines = findScenarioHeaderFieldLines(document);
    if (fieldLines.systemFunctionLine === null || fieldLines.systemFunctionUidLine === null) {
        kotUi.showWarningMessage(t('System function fields were not found in ДанныеСценария.'));
        return;
    }

    const selectedSystemFunction = await promptForSystemFunction(
        t,
        await getProjectScenarioDefaults(document.uri),
        {
            forcePicker: true,
            placeHolder: t('Select system function for the scenario header')
        }
    );
    if (!selectedSystemFunction) {
        return;
    }

    const systemFunctionLine = document.lineAt(fieldLines.systemFunctionLine);
    const systemFunctionUidLine = document.lineAt(fieldLines.systemFunctionUidLine);
    const updated = await editor.edit(editBuilder => {
        editBuilder.replace(
            systemFunctionLine.range,
            buildYamlHeaderFieldLine(systemFunctionLine.text, 'ФункцияСистемы', selectedSystemFunction.name)
        );
        editBuilder.replace(
            systemFunctionUidLine.range,
            buildYamlHeaderFieldLine(systemFunctionUidLine.text, 'UIDФункцияСистемы', selectedSystemFunction.uid)
        );
    });

    if (!updated) {
        kotUi.showWarningMessage(t('Failed to update scenario system function.'));
    }
}

function resolveMainScenarioUriFromTestSettingsDocument(document: vscode.TextDocument): vscode.Uri {
    const testDirectory = path.dirname(document.uri.fsPath);
    const scenarioDirectory = path.dirname(testDirectory);
    return vscode.Uri.file(path.join(scenarioDirectory, 'scen.yaml'));
}

async function resolveSiblingScenarioUriFromTestSettingsDocument(
    document: vscode.TextDocument
): Promise<vscode.Uri | null> {
    const testDirectory = path.dirname(document.uri.fsPath);
    const scenarioDirectory = path.dirname(testDirectory);
    const preferredCandidates = ['scen.yaml', 'main.yaml']
        .map(fileName => vscode.Uri.file(path.join(scenarioDirectory, fileName)));

    for (const candidateUri of preferredCandidates) {
        if (await isScenarioYamlUri(candidateUri)) {
            return candidateUri;
        }
    }

    try {
        const entries = await vscode.workspace.fs.readDirectory(vscode.Uri.file(scenarioDirectory));
        for (const [entryName, entryType] of entries) {
            if (entryType !== vscode.FileType.File || !entryName.toLowerCase().endsWith('.yaml')) {
                continue;
            }

            const candidateUri = vscode.Uri.file(path.join(scenarioDirectory, entryName));
            if (candidateUri.fsPath === document.uri.fsPath) {
                continue;
            }

            if (await isScenarioYamlUri(candidateUri)) {
                return candidateUri;
            }
        }
    } catch {
        return null;
    }

    return null;
}

async function selectScenarioForTestSettingsLink(
    context: vscode.ExtensionContext,
    t: (message: string, ...args: string[]) => string,
    excludeUri?: vscode.Uri
): Promise<{ uid: string; name: string; code: string; yamlFileUri: vscode.Uri } | undefined> {
    const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
    if (!workspaceFolder) {
        kotUi.showWarningMessage(t('No workspace folder is open.'));
        return undefined;
    }

    const catalog = await scanWorkspaceForScenarioCatalog(workspaceFolder.uri);
    if (catalog.all.length === 0) {
        kotUi.showWarningMessage(t('No scenarios found in workspace.'));
        return undefined;
    }

    const items = catalog.all
        .filter(item => !excludeUri || item.yamlFileUri.fsPath !== excludeUri.fsPath)
        .map(item => ({
            label: item.name,
            description: item.scenarioCode || item.uid || '',
            detail: item.yamlFileUri.fsPath,
            scenarioInfo: item
        }))
        .sort((left, right) => left.label.localeCompare(right.label, undefined, { sensitivity: 'base' }));

    const pickedItem = await kotUi.showQuickPick(items, {
        title: t('Select scenario for run settings'),
        placeHolder: t('Choose the scenario linked to this run settings file'),
        ignoreFocusOut: true,
        matchOnDescription: true,
        matchOnDetail: true
    });
    if (!pickedItem) {
        return undefined;
    }

    const scenarioInfo = pickedItem.scenarioInfo;
    const parsedScenarioValues = parseYamlSectionFieldValues(
        Buffer.from(await vscode.workspace.fs.readFile(scenarioInfo.yamlFileUri)).toString('utf-8'),
        'ДанныеСценария',
        ['UID', 'Имя', 'Код']
    );
    const uid = parsedScenarioValues.UID || scenarioInfo.uid || '';
    const name = parsedScenarioValues.Имя || scenarioInfo.name || '';
    const code = parsedScenarioValues.Код || scenarioInfo.scenarioCode || name;
    if (!uid || !name) {
        kotUi.showWarningMessage(t('Selected scenario does not contain required UID/Имя fields.'));
        return undefined;
    }

    return {
        uid,
        name,
        code,
        yamlFileUri: scenarioInfo.yamlFileUri
    };
}

async function getActiveTestSettingsEditor(
    context: vscode.ExtensionContext, target?: vscode.Uri, allowProcessSettings = false
): Promise<{ t: (message: string, ...args: string[]) => string; editor: vscode.TextEditor; fieldLines: ReturnType<typeof findTestSettingsFieldLines>; version: number; source: string; }> {
    const t = await getTranslator(context.extensionUri);
    const active = vscode.window.activeTextEditor;
    const editor = target && active?.document.uri.toString() !== target.toString()
        ? await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(target), { preview: false }) : active;
    if (!editor) {
        throw new Error(t('No active editor.'));
    }

    if (!isTestSettingsYamlFile(editor.document) && !(allowProcessSettings && isProcessTestSettingsYamlFile(editor.document))) {
        throw new Error(t('Open a run settings YAML file to use this command.'));
    }

    return {
        t,
        editor,
        fieldLines: findTestSettingsFieldLines(editor.document), version: editor.document.version, source: editor.document.getText()
    };
}

async function applyTestSettingsFieldUpdates(
    editor: vscode.TextEditor,
    fieldLines: ReturnType<typeof findTestSettingsFieldLines>,
    updates: Partial<Record<keyof ReturnType<typeof findTestSettingsFieldLines>, { fieldName: string; value: string }>>,
    expected?: { version: number; source: string }
): Promise<boolean> {
    if (expected && (editor.document.version !== expected.version || editor.document.getText() !== expected.source)) { return false; }
    return editor.edit(editBuilder => {
        for (const [fieldKey, nextValue] of Object.entries(updates) as Array<[keyof typeof updates, { fieldName: string; value: string } | undefined]>) {
            if (!nextValue) {
                continue;
            }

            const lineIndex = fieldLines[fieldKey as keyof ReturnType<typeof findTestSettingsFieldLines>];
            if (lineIndex === null || lineIndex === undefined) {
                continue;
            }

            const line = editor.document.lineAt(lineIndex);
            editBuilder.replace(
                line.range,
                buildYamlHeaderFieldLine(line.text, nextValue.fieldName, nextValue.value)
            );
        }
    });
}

export async function handleChangeTestSettingsEtalonBaseFromEditor(context: vscode.ExtensionContext, target?: vscode.Uri): Promise<void> {
    let resolvedEditor: Awaited<ReturnType<typeof getActiveTestSettingsEditor>>;
    try {
        resolvedEditor = await getActiveTestSettingsEditor(context, target, true);
    } catch (error) {
        const t = await getTranslator(context.extensionUri);
        kotUi.showWarningMessage(error instanceof Error ? error.message : t('Failed to open run settings editor context.'));
        return;
    }

    const { t, editor, fieldLines } = resolvedEditor;
    if (fieldLines.etalonBaseNameLine === null || fieldLines.modelDbIdLine === null) {
        kotUi.showWarningMessage(t('Reference infobase fields were not found in ДанныеТеста.'));
        return;
    }

    const currentValues = parseYamlSectionFieldValues(
        editor.document.getText(),
        'ДанныеТеста',
        ['ЭталоннаяБазаИмя', 'ИдентификаторБазы']
    );
    const selectedBase = await promptForEtalonBaseChoice(
        t,
        context,
        currentValues.ЭталоннаяБазаИмя || '',
        currentValues.ИдентификаторБазы || ''
    );
    if (!selectedBase) {
        return;
    }

    const updated = await applyTestSettingsFieldUpdates(editor, fieldLines, {
        etalonBaseNameLine: {
            fieldName: 'ЭталоннаяБазаИмя',
            value: selectedBase.baseName
        },
        modelDbIdLine: {
            fieldName: 'ИдентификаторБазы',
            value: selectedBase.baseId
        }
    }, resolvedEditor);
    if (!updated) {
        kotUi.showWarningMessage(t('Failed to update reference infobase fields.'));
    }
}

export async function handleChangeTestSettingsScenarioFromEditor(context: vscode.ExtensionContext): Promise<void> {
    let resolvedEditor: Awaited<ReturnType<typeof getActiveTestSettingsEditor>>;
    try {
        resolvedEditor = await getActiveTestSettingsEditor(context);
    } catch (error) {
        const t = await getTranslator(context.extensionUri);
        kotUi.showWarningMessage(error instanceof Error ? error.message : t('Failed to open run settings editor context.'));
        return;
    }

    const { t, editor, fieldLines } = resolvedEditor;
    const siblingScenarioUri = await resolveSiblingScenarioUriFromTestSettingsDocument(editor.document);
    const quickPickItems: Array<{
        label: string;
        detail: string;
        action: 'rename' | 'relink' | 'sync';
    }> = [];

    if (siblingScenarioUri) {
        quickPickItems.push(
            {
                label: t('Rename linked scenario'),
                detail: siblingScenarioUri.fsPath,
                action: 'rename'
            },
            {
                label: t('Sync from linked scenario'),
                detail: siblingScenarioUri.fsPath,
                action: 'sync'
            }
        );
    }

    quickPickItems.push({
        label: t('Link to another scenario'),
        detail: t('Select another scenario in the workspace and update Код, UIDСценария, Имя, СценарийНаименование.'),
        action: 'relink'
    });

    const pickedAction = await kotUi.showQuickPick(quickPickItems, {
        title: t('Change linked scenario'),
        placeHolder: t('Choose how to update the scenario reference in this run settings file'),
        ignoreFocusOut: true
    });
    if (!pickedAction) {
        return;
    }

    if (pickedAction.action === 'rename') {
        if (!siblingScenarioUri) {
            kotUi.showWarningMessage(t('Sibling scenario YAML was not found.'));
            return;
        }

        const scenarioDocument = await vscode.workspace.openTextDocument(siblingScenarioUri);
        await vscode.window.showTextDocument(scenarioDocument, { preview: false });
        await vscode.commands.executeCommand('kotTestToolkit.renameScenarioFromEditor');
        return;
    }

    if (pickedAction.action === 'sync') {
        await handleSyncTestSettingsFromScenario(context);
        return;
    }

    const selectedScenario = await selectScenarioForTestSettingsLink(context, t, siblingScenarioUri || undefined);
    if (!selectedScenario) {
        return;
    }

    const updated = await applyTestSettingsFieldUpdates(editor, fieldLines, {
        codeLine: {
            fieldName: 'Код',
            value: selectedScenario.code
        },
        nameLine: {
            fieldName: 'Имя',
            value: selectedScenario.name
        },
        scenarioUidLine: {
            fieldName: 'UIDСценария',
            value: selectedScenario.uid
        },
        scenarioNameLine: {
            fieldName: 'СценарийНаименование',
            value: selectedScenario.name
        }
    });
    if (!updated) {
        kotUi.showWarningMessage(t('Failed to update linked scenario fields in run settings.'));
        return;
    }

    kotUi.showInformationMessage(t('Run settings linked to scenario "{0}".', selectedScenario.name));
}

export async function handleChangeTestSettingsUserProfileFromEditor(context: vscode.ExtensionContext, target?: vscode.Uri): Promise<void> {
    let resolvedEditor: Awaited<ReturnType<typeof getActiveTestSettingsEditor>>;
    try {
        resolvedEditor = await getActiveTestSettingsEditor(context, target, true);
    } catch (error) {
        const t = await getTranslator(context.extensionUri);
        kotUi.showWarningMessage(error instanceof Error ? error.message : t('Failed to open run settings editor context.'));
        return;
    }

    const { t, editor, fieldLines } = resolvedEditor;
    if (fieldLines.userProfileLine === null) {
        kotUi.showWarningMessage(t('ПрофильПользователя was not found in ДанныеТеста.'));
        return;
    }

    const currentValues = parseYamlSectionFieldValues(
        editor.document.getText(),
        'ДанныеТеста',
        ['ЭталоннаяБазаИмя', 'ИдентификаторБазы', 'ПрофильПользователя']
    );
    const etalonBasesState = await loadResolvedEtalonBasesState(context, t);
    let selectedBase = findEtalonBaseByIdOrName(
        etalonBasesState.bases,
        currentValues.ИдентификаторБазы || currentValues.ЭталоннаяБазаИмя || ''
    );
    let selectedBaseValues: Pick<SelectedEtalonBaseValues, 'baseName' | 'baseId'> | undefined;
    if (!selectedBase) {
        selectedBaseValues = await promptForEtalonBaseChoice(
            t,
            context,
            currentValues.ЭталоннаяБазаИмя || '',
            currentValues.ИдентификаторБазы || ''
        );
        if (!selectedBaseValues) {
            return;
        }
        selectedBase = findEtalonBaseByIdOrName(
            (await loadResolvedEtalonBasesState(context, t)).bases,
            selectedBaseValues.baseId || selectedBaseValues.baseName
        );
    }

    const config = workspaceSettings.getConfiguration('kotTestToolkit');
    const defaultProfile = currentValues.ПрофильПользователя
        || getNewScenarioDefaults(config).userProfile;

    const nextProfileName = selectedBase
        ? await pickEtalonBaseUserProfile(
            t,
            selectedBase,
            defaultProfile,
            t('Select user profile for run settings')
        )
        : await promptForEtalonBaseUserProfile(t, defaultProfile);
    if (nextProfileName === undefined) {
        return;
    }

    const updated = await applyTestSettingsFieldUpdates(editor, fieldLines, {
        etalonBaseNameLine: selectedBaseValues
            ? {
                fieldName: 'ЭталоннаяБазаИмя',
                value: selectedBaseValues.baseName
            }
            : undefined,
        modelDbIdLine: selectedBaseValues
            ? {
                fieldName: 'ИдентификаторБазы',
                value: selectedBaseValues.baseId
            }
            : undefined,
        userProfileLine: {
            fieldName: 'ПрофильПользователя',
            value: nextProfileName
        }
    }, resolvedEditor);
    if (!updated) {
        kotUi.showWarningMessage(t('Failed to update test user profile.'));
    }
}

export async function handleSyncTestSettingsFromScenario(context: vscode.ExtensionContext): Promise<void> {
    let resolvedEditor: Awaited<ReturnType<typeof getActiveTestSettingsEditor>>;
    try {
        resolvedEditor = await getActiveTestSettingsEditor(context);
    } catch (error) {
        const t = await getTranslator(context.extensionUri);
        kotUi.showWarningMessage(error instanceof Error ? error.message : t('Failed to open run settings editor context.'));
        return;
    }

    const { t, editor, fieldLines } = resolvedEditor;
    const fallbackScenarioUri = resolveMainScenarioUriFromTestSettingsDocument(editor.document);
    const scenarioUri = await resolveSiblingScenarioUriFromTestSettingsDocument(editor.document) || fallbackScenarioUri;
    let scenarioText: string;

    try {
        scenarioText = Buffer.from(await vscode.workspace.fs.readFile(scenarioUri)).toString('utf-8');
    } catch (error) {
        kotUi.showErrorMessage(t('Failed to read sibling scenario YAML near run settings: {0}', String(error)));
        return;
    }

    const scenarioValues = parseYamlSectionFieldValues(
        scenarioText,
        'ДанныеСценария',
        ['UID', 'Имя', 'Код']
    );
    const currentTestSettingsValues = parseYamlSectionFieldValues(
        editor.document.getText(),
        'ДанныеТеста',
        ['Код', 'Имя', 'UIDСценария', 'СценарийНаименование']
    );
    const nextCode = scenarioValues.Код || scenarioValues.Имя;
    const nextName = scenarioValues.Имя;
    const nextUid = scenarioValues.UID;
    if (!nextUid && !nextName && !nextCode) {
        kotUi.showWarningMessage(t('No synchronizable fields were found in the sibling scenario YAML.'));
        return;
    }

    const pendingUpdates: Partial<Record<keyof ReturnType<typeof findTestSettingsFieldLines>, { fieldName: string; value: string }>> = {};
    if (nextCode && currentTestSettingsValues.Код !== nextCode) {
        pendingUpdates.codeLine = {
            fieldName: 'Код',
            value: nextCode
        };
    }
    if (nextName && currentTestSettingsValues.Имя !== nextName) {
        pendingUpdates.nameLine = {
            fieldName: 'Имя',
            value: nextName
        };
    }
    if (nextUid && currentTestSettingsValues.UIDСценария !== nextUid) {
        pendingUpdates.scenarioUidLine = {
            fieldName: 'UIDСценария',
            value: nextUid
        };
    }
    if (nextName && currentTestSettingsValues.СценарийНаименование !== nextName) {
        pendingUpdates.scenarioNameLine = {
            fieldName: 'СценарийНаименование',
            value: nextName
        };
    }

    if (Object.keys(pendingUpdates).length === 0) {
        kotUi.showInformationMessage(t('Run settings are already synchronized with the sibling scenario YAML.'));
        return;
    }

    const updated = await applyTestSettingsFieldUpdates(editor, fieldLines, pendingUpdates);

    if (!updated) {
        kotUi.showWarningMessage(t('Failed to synchronize run settings from the sibling scenario YAML.'));
        return;
    }

    kotUi.showInformationMessage(t('Run settings synchronized from the sibling scenario YAML.'));
}

async function chooseSystemFunctionProject(t: (message: string, ...args: string[]) => string): Promise<vscode.Uri | undefined> {
    const environment = projectLibraryEnvironment();
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === 'file') {
        try { resolveProjectLibraryRoot(active.fsPath, environment.workspaceRoots, environment.scanRoots); return active; }
        catch { /* An unrelated editor does not identify the catalog project. */ }
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    const roots = [...new Set([...environment.workspaceRoots, ...environment.scanRoots].map(root =>
        resolveProjectLibraryRoot(root, environment.workspaceRoots, environment.scanRoots)))];
    if (roots.length === 1) { return vscode.Uri.file(roots[0]); }
    if (!roots.length) { throw new Error(t('No workspace folder is open.')); }
    const picked = await kotUi.showQuickPick(roots.map(root => ({ label: folders.find(folder => path.resolve(folder.uri.fsPath) === path.resolve(root))?.name || path.basename(root),
        description: root, uri: vscode.Uri.file(root) })),
        { title: t('System functions'), placeHolder: t('Select project for system functions'), ignoreFocusOut: true });
    return picked?.uri;
}

export async function handleManageSystemFunctions(context: vscode.ExtensionContext): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const target = await chooseSystemFunctionProject(t);
    if (!target) { return; }
    const { projectSystemFunctionStore } = await import('./projectSystemFunctions.js');
    const store = projectSystemFunctionStore(target);
    let systemFunctions = [...(await getProjectScenarioDefaults(target)).systemFunctions];
    let savedFunctions = [...systemFunctions];
    const save = async () => {
        await store.replaceSystemFunctions(systemFunctions, savedFunctions);
        savedFunctions = [...systemFunctions];
    };

    while (true) {
        const items: SystemFunctionQuickPickItem[] = [
                ...systemFunctions.map((systemFunction, index) => ({
                    label: systemFunction.name,
                    description: systemFunction.uid,
                    detail: index === 0 ? t('Default') : undefined,
                    entryKind: 'systemFunction' as const,
                    uid: systemFunction.uid
                })),
                {
                    label: t('Add system function'),
                    detail: t('Create a new system function entry'),
                    entryKind: 'add' as const
                }
            ];
        const pickedItem = await vscode.window.showQuickPick<SystemFunctionQuickPickItem>(
            items,
            {
                placeHolder: t('Manage available system functions'),
                title: t('System functions'),
                ignoreFocusOut: true
            }
        );

        if (!pickedItem) {
            return;
        }

        if (pickedItem.entryKind === 'add') {
            const name = await promptForSystemFunctionName(t);
            if (name === undefined) {
                continue;
            }

            const uid = generateUniqueSystemFunctionUid(systemFunctions);

            systemFunctions = [...systemFunctions, { name, uid }];
            await save();
            continue;
        }

        const currentIndex = findSystemFunctionIndexByUid(systemFunctions, pickedItem.uid);
        if (currentIndex === -1) {
            continue;
        }

        const currentSystemFunction = systemFunctions[currentIndex];
        const action = await kotUi.showQuickPick(
            [
                {
                    label: t('Set as default'),
                    detail: t('Move this function to the first position in the list.'),
                    action: 'makeDefault' as const
                },
                {
                    label: t('Edit name'),
                    detail: t('Change the display name of this system function.'),
                    action: 'editName' as const
                },
                {
                    label: t('Edit UID'),
                    detail: t('Change the GUID of this system function.'),
                    action: 'editUid' as const
                },
                {
                    label: t('Delete'),
                    detail: t('Remove this system function from the list.'),
                    action: 'delete' as const
                }
            ],
            {
                placeHolder: t('Choose action for system function "{0}"', currentSystemFunction.name),
                title: t('System functions'),
                ignoreFocusOut: true
            }
        );

        if (!action) {
            continue;
        }

        if (action.action === 'makeDefault') {
            if (currentIndex > 0) {
                systemFunctions = [
                    currentSystemFunction,
                    ...systemFunctions.filter((_, index) => index !== currentIndex)
                ];
                await save();
            }
            continue;
        }

        if (action.action === 'editName') {
            const updatedName = await promptForSystemFunctionName(t, currentSystemFunction.name);
            if (updatedName === undefined) {
                continue;
            }

            systemFunctions = systemFunctions.map((systemFunction, index) =>
                index === currentIndex
                    ? { ...systemFunction, name: updatedName }
                    : systemFunction
            );
            await save();
            continue;
        }

        if (action.action === 'editUid') {
            const updatedUid = await promptForSystemFunctionUid(t, currentSystemFunction.uid);
            if (updatedUid === undefined) {
                continue;
            }

            const duplicateIndex = findSystemFunctionIndexByUid(systemFunctions, updatedUid);
            if (duplicateIndex !== -1 && duplicateIndex !== currentIndex) {
                kotUi.showErrorMessage(t('System function with UID "{0}" already exists.', updatedUid));
                continue;
            }

            systemFunctions = systemFunctions.map((systemFunction, index) =>
                index === currentIndex
                    ? { ...systemFunction, uid: updatedUid }
                    : systemFunction
            );
            await save();
            continue;
        }

        if (systemFunctions.length === 1) {
            kotUi.showWarningMessage(t('At least one system function must remain in the list.'));
            continue;
        }

        systemFunctions = systemFunctions.filter((_, index) => index !== currentIndex);
        await save();
    }
}

async function promptForEtalonBaseDtPath(
    t: (message: string, ...args: string[]) => string,
    workspaceRootPath: string,
    initialValue: string
): Promise<string | undefined> {
    const dtPathMode = await kotUi.showQuickPick(
        [
            {
                label: t('Choose .dt file'),
                detail: t('Pick a DT file from the file system.'),
                action: 'pickFile' as const
            },
            {
                label: t('Enter path manually'),
                detail: initialValue || t('Type a relative or absolute path to the DT file.'),
                action: 'manual' as const
            },
            {
                label: t('Clear DT path'),
                detail: t('Keep the reference infobase without a default DT file.'),
                action: 'clear' as const
            }
        ],
        {
            title: t('Reference infobase DT file'),
            placeHolder: t('Choose how to set ПутьКФайлуВыгрузки'),
            ignoreFocusOut: true
        }
    );

    if (!dtPathMode) {
        return undefined;
    }

    if (dtPathMode.action === 'clear') {
        return '';
    }

    if (dtPathMode.action === 'manual') {
        const manualValue = await kotUi.showInputBox({
            prompt: t('Enter DT file path'),
            value: initialValue,
            ignoreFocusOut: true
        });
        return manualValue === undefined ? undefined : manualValue.trim();
    }

    const defaultUri = initialValue.trim() && canUseEtalonBaseDtFileAsDefaultUri(initialValue.trim())
        ? vscode.Uri.file(initialValue.trim())
        : vscode.Uri.file(workspaceRootPath);
    const pickedFile = await kotUi.showOpenDialog({
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        title: t('Choose DT file'),
        openLabel: t('Use this DT file'),
        filters: {
            [t('1C DT files (*.dt)')]: ['dt']
        },
        defaultUri
    });
    if (!pickedFile || pickedFile.length === 0) {
        return undefined;
    }

    return pickedFile[0].fsPath;
}

export async function promptForEtalonBaseProfileValues(
    t: (message: string, ...args: string[]) => string,
    initialProfile?: Partial<EtalonBaseUserProfile>
): Promise<EtalonBaseUserProfile | undefined> {
    const profileName = await promptForRequiredString(
        t('Enter profile name'),
        initialProfile?.profileName || '',
        t('Profile name cannot be empty')
    );
    if (profileName === undefined) {
        return undefined;
    }

    const login = await kotUi.showInputBox({
        prompt: t('Enter login for profile "{0}"', profileName),
        value: initialProfile?.login || profileName,
        ignoreFocusOut: true
    });
    if (login === undefined) {
        return undefined;
    }

    const password = await kotUi.showInputBox({
        prompt: t('Enter password for profile "{0}"', profileName),
        value: initialProfile?.password || '',
        password: true,
        ignoreFocusOut: true
    });
    if (password === undefined) {
        return undefined;
    }

    return {
        profileName,
        login: login.trim(),
        password
    };
}

async function manageEtalonBaseProfiles(
    t: (message: string, ...args: string[]) => string,
    base: EtalonBaseDefinition
): Promise<EtalonBaseDefinition | undefined> {
    let nextBase = {
        ...base,
        userProfiles: [...base.userProfiles]
    };

    while (true) {
        const items: EtalonProfileQuickPickItem[] = [
                ...nextBase.userProfiles.map(profile => ({
                    label: profile.profileName,
                    description: profile.login || undefined,
                    detail: profile.password ? t('Password is set') : t('Password is empty'),
                    entryKind: 'profile' as const,
                    profileName: profile.profileName
                })),
                {
                    label: t('Add user profile'),
                    detail: t('Create a new profile for this reference infobase.'),
                    entryKind: 'add' as const
                }
            ];
        const pickedItem = await vscode.window.showQuickPick<EtalonProfileQuickPickItem>(
            items,
            {
                title: t('User profiles for "{0}"', base.name || base.databaseId),
                placeHolder: t('Choose a profile to edit or add a new one'),
                ignoreFocusOut: true
            }
        );

        if (!pickedItem) {
            return nextBase;
        }

        if (pickedItem.entryKind === 'add') {
            const newProfile = await promptForEtalonBaseProfileValues(t);
            if (!newProfile) {
                continue;
            }

            nextBase = {
                ...nextBase,
                userProfiles: [...nextBase.userProfiles, newProfile]
            };
            continue;
        }

        const currentIndex = nextBase.userProfiles.findIndex(profile => profile.profileName === pickedItem.profileName);
        if (currentIndex === -1) {
            continue;
        }

        const currentProfile = nextBase.userProfiles[currentIndex];
        const action = await kotUi.showQuickPick(
            [
                {
                    label: t('Edit profile'),
                    detail: t('Change profile name, login and password.'),
                    action: 'edit' as const
                },
                {
                    label: t('Delete profile'),
                    detail: t('Remove this profile from the reference infobase.'),
                    action: 'delete' as const
                }
            ],
            {
                title: t('User profile "{0}"', currentProfile.profileName),
                ignoreFocusOut: true
            }
        );

        if (!action) {
            continue;
        }

        if (action.action === 'edit') {
            const updatedProfile = await promptForEtalonBaseProfileValues(t, currentProfile);
            if (!updatedProfile) {
                continue;
            }

            nextBase = {
                ...nextBase,
                userProfiles: nextBase.userProfiles.map((profile, index) =>
                    index === currentIndex
                        ? updatedProfile
                        : profile
                )
            };
            continue;
        }

        nextBase = {
            ...nextBase,
            userProfiles: nextBase.userProfiles.filter((_, index) => index !== currentIndex)
        };
    }
}

export async function promptForEtalonBaseValues(
    t: (message: string, ...args: string[]) => string,
    workspaceRootPath: string,
    initialBase?: Partial<EtalonBaseDefinition>
): Promise<EtalonBaseDefinition | undefined> {
    const name = await promptForEtalonBaseName(t, initialBase?.name || 'EtalonDrive');
    if (name === undefined) {
        return undefined;
    }

    const databaseId = await promptForEtalonBaseId(t, initialBase?.databaseId || name);
    if (databaseId === undefined) {
        return undefined;
    }

    const dtFilePath = await promptForEtalonBaseDtPath(
        t,
        workspaceRootPath,
        initialBase?.dtFilePath || ''
    );
    if (dtFilePath === undefined) {
        return undefined;
    }

    return {
        name,
        databaseId,
        dtFilePath,
        userProfiles: initialBase?.userProfiles ? [...initialBase.userProfiles] : []
    };
}

async function openEtalonBasesDocument(filePath: string): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    await vscode.window.showTextDocument(document, { preview: false });
}

export async function handleManageEtalonBases(context: vscode.ExtensionContext, owningWorkspaceRootPath?: string): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    let etalonBasesState = await loadResolvedEtalonBasesState(context, t, owningWorkspaceRootPath);

    while (true) {
        const items: EtalonBaseQuickPickItem[] = [
                ...etalonBasesState.bases.map(base => ({
                    label: base.name || base.databaseId,
                    description: base.databaseId,
                    detail: base.dtFilePath
                        ? t('DT: {0} · Profiles: {1}', base.dtFilePath, String(base.userProfiles.length))
                        : t('Profiles: {0}', String(base.userProfiles.length)),
                    entryKind: 'base' as const,
                    databaseId: base.databaseId
                })),
                {
                    label: t('Add reference infobase'),
                    detail: t('Create a new reference infobase entry in bases.yaml.'),
                    entryKind: 'add' as const
                },
                {
                    label: t('Import bases.yaml from file'),
                    detail: t('Load reference infobases from an external YAML file into the current ModelDBSettings path.'),
                    entryKind: 'import' as const
                },
                {
                    label: t('Export bases.yaml to file'),
                    detail: t('Save the current reference infobases to an external YAML file.'),
                    entryKind: 'export' as const
                },
                {
                    label: t('Open current bases.yaml'),
                    detail: etalonBasesState.configuredPath || getDefaultModelDbSettingsValue(),
                    entryKind: 'openCurrent' as const
                }
            ];
        const pickedItem = await vscode.window.showQuickPick<EtalonBaseQuickPickItem>(
            items,
            {
                title: t('Reference infobases'),
                placeHolder: t('ModelDBSettings: {0}', etalonBasesState.configuredPath || getDefaultModelDbSettingsValue()),
                ignoreFocusOut: true
            }
        );

        if (!pickedItem) {
            return;
        }

        if (pickedItem.entryKind === 'add') {
            const nextBase = await promptForEtalonBaseValues(t, etalonBasesState.workspaceRootPath);
            if (!nextBase) {
                continue;
            }

            const managedBase = await manageEtalonBaseProfiles(t, nextBase);
            if (!managedBase) {
                continue;
            }

            etalonBasesState = {
                ...etalonBasesState,
                bases: [...etalonBasesState.bases, managedBase]
            };
            await saveEtalonBasesToFile(etalonBasesState.resolvedPath, etalonBasesState.bases);
            continue;
        }

        if (pickedItem.entryKind === 'import') {
            const selectedFile = await kotUi.showOpenDialog({
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                title: t('Import bases.yaml'),
                openLabel: t('Import'),
                filters: {
                    [t('YAML files (*.yaml)')]: ['yaml', 'yml']
                }
            });
            if (!selectedFile || selectedFile.length === 0) {
                continue;
            }

            const importedBases = await loadEtalonBasesFromFile(selectedFile[0].fsPath);
            etalonBasesState = {
                ...etalonBasesState,
                bases: importedBases
            };
            await saveEtalonBasesToFile(etalonBasesState.resolvedPath, etalonBasesState.bases);
            kotUi.showInformationMessage(
                t('Imported {0} reference infobases into {1}.', String(importedBases.length), etalonBasesState.configuredPath || getDefaultModelDbSettingsValue())
            );
            continue;
        }

        if (pickedItem.entryKind === 'export') {
            const selectedTarget = await kotUi.showSaveDialog({
                title: t('Export bases.yaml'),
                saveLabel: t('Export'),
                defaultUri: vscode.Uri.file(path.join(etalonBasesState.workspaceRootPath, 'bases.yaml')),
                filters: {
                    [t('YAML files (*.yaml)')]: ['yaml']
                }
            });
            if (!selectedTarget) {
                continue;
            }

            await saveEtalonBasesToFile(selectedTarget.fsPath, etalonBasesState.bases);
            kotUi.showInformationMessage(t('Exported reference infobases to {0}.', selectedTarget.fsPath));
            continue;
        }

        if (pickedItem.entryKind === 'openCurrent') {
            await saveEtalonBasesToFile(etalonBasesState.resolvedPath, etalonBasesState.bases);
            await openEtalonBasesDocument(etalonBasesState.resolvedPath);
            continue;
        }

        const currentBaseIndex = etalonBasesState.bases.findIndex(base => base.databaseId === pickedItem.databaseId);
        if (currentBaseIndex === -1) {
            continue;
        }

        const currentBase = etalonBasesState.bases[currentBaseIndex];
        const action = await kotUi.showQuickPick(
            [
                {
                    label: t('Edit base'),
                    detail: t('Change name, identifier and DT path.'),
                    action: 'edit' as const
                },
                {
                    label: t('Manage user profiles'),
                    detail: t('Add, edit or delete user profiles for this reference infobase.'),
                    action: 'profiles' as const
                },
                {
                    label: t('Delete'),
                    detail: t('Remove this reference infobase from bases.yaml.'),
                    action: 'delete' as const
                }
            ],
            {
                title: t('Reference infobase "{0}"', currentBase.name || currentBase.databaseId),
                ignoreFocusOut: true
            }
        );

        if (!action) {
            continue;
        }

        if (action.action === 'edit') {
            const updatedBase = await promptForEtalonBaseValues(t, etalonBasesState.workspaceRootPath, currentBase);
            if (!updatedBase) {
                continue;
            }

            const updatedProfiles = await manageEtalonBaseProfiles(t, {
                ...updatedBase,
                userProfiles: [...currentBase.userProfiles]
            });
            if (!updatedProfiles) {
                continue;
            }

            etalonBasesState = {
                ...etalonBasesState,
                bases: etalonBasesState.bases.map((base, index) =>
                    index === currentBaseIndex
                        ? updatedProfiles
                        : base
                )
            };
            await saveEtalonBasesToFile(etalonBasesState.resolvedPath, etalonBasesState.bases);
            continue;
        }

        if (action.action === 'profiles') {
            const updatedBase = await manageEtalonBaseProfiles(t, currentBase);
            if (!updatedBase) {
                continue;
            }

            etalonBasesState = {
                ...etalonBasesState,
                bases: etalonBasesState.bases.map((base, index) =>
                    index === currentBaseIndex
                        ? updatedBase
                        : base
                )
            };
            await saveEtalonBasesToFile(etalonBasesState.resolvedPath, etalonBasesState.bases);
            continue;
        }

        etalonBasesState = {
            ...etalonBasesState,
            bases: etalonBasesState.bases.filter((_, index) => index !== currentBaseIndex)
        };
        await saveEtalonBasesToFile(etalonBasesState.resolvedPath, etalonBasesState.bases);
    }
}

function createScenarioHeaderValues(
    defaults: NewScenarioDefaults,
    systemFunction: ConfiguredSystemFunction,
    reportLevel2: string
): ScenarioHeaderValues {
    return {
        project: defaults.project,
        systemFunctionName: systemFunction.name,
        systemFunctionUid: systemFunction.uid,
        allowCrossFunctionUsage: defaults.allowCrossFunctionUsage,
        userProfile: defaults.userProfile,
        reportLevel1: defaults.reportLevel1,
        reportLevel2
    };
}

async function promptForBooleanValue(
    t: (message: string, ...args: string[]) => string,
    prompt: string,
    defaultValue: boolean
): Promise<boolean | undefined> {
    const yesItem = { label: t('Yes'), value: true, detail: defaultValue ? t('Default') : undefined };
    const noItem = { label: t('No'), value: false, detail: !defaultValue ? t('Default') : undefined };
    const pickedValue = await kotUi.showQuickPick(
        defaultValue ? [yesItem, noItem] : [noItem, yesItem],
        {
            placeHolder: prompt,
            title: t('Default value: {0}', defaultValue ? t('Yes') : t('No')),
            ignoreFocusOut: true
        }
    );

    return pickedValue?.value;
}

async function promptForScenarioCategory(
    existingCategories: readonly string[],
    t: (message: string, ...args: string[]) => string
): Promise<string | undefined> {
    const items: ScenarioCategoryQuickPickItem[] = [
        ...existingCategories.map(category => ({
            label: category,
            entryKind: 'category' as const,
            category
        })),
        {
            label: `$(add) ${t('Create new category…')}`,
            entryKind: 'create'
        },
        {
            label: `$(circle-slash) ${t('No category')}`,
            entryKind: 'none'
        }
    ];
    const selected = await kotUi.showQuickPick(items, {
        title: t('Nested scenario category'),
        placeHolder: t('Select an existing category, create a new one, or continue without a category'),
        ignoreFocusOut: true
    });
    if (!selected) {
        return undefined;
    }
    if (selected.entryKind === 'none') {
        return '';
    }
    if (selected.entryKind === 'category') {
        return selected.category;
    }
    const value = await kotUi.showInputBox({
        title: t('Nested scenario category'),
        prompt: t('Enter a category for the nested scenario.'),
        ignoreFocusOut: true,
        validateInput: input => validateScenarioCategoryValue(input, t)
    });
    return value?.trim();
}

async function promptForScenarioHeaderValues(
    t: (message: string, ...args: string[]) => string,
    defaults: NewScenarioDefaults,
    systemFunction: ConfiguredSystemFunction,
    reportLevel2: string,
    reportLevel2Prompt: string,
    target: vscode.Uri,
    initialResponsible = ''
): Promise<ScenarioHeaderValues | undefined> {
    const baseValues = createScenarioHeaderValues(defaults, systemFunction, reportLevel2);
    const responsible = await promptForCreationProperty(target, 'responsibles', 'Responsible', initialResponsible, t, true);
    if (responsible === undefined) { return undefined; }
    baseValues.responsible = responsible;
    const mode = await kotUi.showQuickPick([
        { label: t('Use defaults'), mode: 'defaults',
            detail: t('Project: {0}; report levels: {1} / {2}', baseValues.project, baseValues.reportLevel1, baseValues.reportLevel2) },
        { label: t('Fill manually'), mode: 'manual', detail: t('Prompt for each remaining header field and prefill it from workspace defaults.') }
    ], { title: t('Scenario header fields'), ignoreFocusOut: true });
    if (!mode) { return undefined; }
    if (mode.mode === 'defaults') { return baseValues; }
    const project = await promptForCreationProperty(target, 'projects', 'Project', baseValues.project, t);
    if (project === undefined) {
        return undefined;
    }

    const allowCrossFunctionUsage = await promptForBooleanValue(
        t,
        t('Allow usage from other system functions?'),
        baseValues.allowCrossFunctionUsage
    );
    if (allowCrossFunctionUsage === undefined) {
        return undefined;
    }

    const userProfile = await promptForRequiredString(
        t('Enter user profile'),
        baseValues.userProfile,
        t('User profile cannot be empty')
    );
    if (userProfile === undefined) {
        return undefined;
    }

    const reportLevel1 = await promptForCreationProperty(target, 'reportLevel1', 'Report level 1', baseValues.reportLevel1, t);
    if (reportLevel1 === undefined) {
        return undefined;
    }

    const reportLevel2Value = await promptForCreationProperty(target, 'reportLevel2', reportLevel2Prompt, baseValues.reportLevel2, t);
    if (reportLevel2Value === undefined) {
        return undefined;
    }

    return {
        ...baseValues,
        project,
        allowCrossFunctionUsage,
        userProfile,
        reportLevel1,
        reportLevel2: reportLevel2Value
    };
}

async function isExistingDirectory(uri: vscode.Uri): Promise<boolean> {
    try {
        const stat = await vscode.workspace.fs.stat(uri);
        return (stat.type & vscode.FileType.Directory) !== 0;
    } catch {
        return false;
    }
}

function resolveConfiguredYamlSourceDirectoryUri(
    workspaceRootUri: vscode.Uri,
    configuredYamlSourceDirectory: string
): vscode.Uri {
    const trimmedPath = configuredYamlSourceDirectory.trim();
    if (!trimmedPath) {
        return workspaceRootUri;
    }

    return path.isAbsolute(trimmedPath)
        ? vscode.Uri.file(trimmedPath)
        : vscode.Uri.joinPath(workspaceRootUri, trimmedPath);
}

async function getDefaultMainScenarioDirectory(
    config: vscode.WorkspaceConfiguration
): Promise<vscode.Uri | undefined> {
    const workspaceRootUri = getWorkspaceRootUri();
    if (!workspaceRootUri) {
        return undefined;
    }

    const configuredYamlSourceDirectory = getScenarioScanRootPath();
    const yamlSourceDirectoryUri = resolveConfiguredYamlSourceDirectoryUri(workspaceRootUri, configuredYamlSourceDirectory);
    const candidateDirectories = [
        vscode.Uri.joinPath(yamlSourceDirectoryUri, 'Drive', 'Parent scenarios'),
        vscode.Uri.joinPath(yamlSourceDirectoryUri, 'Parent scenarios'),
        yamlSourceDirectoryUri
    ];

    for (const candidateDirectory of candidateDirectories) {
        if (await isExistingDirectory(candidateDirectory)) {
            return candidateDirectory;
        }
    }

    return workspaceRootUri;
}

function normalizeScenarioName(name: string): string {
    return name.trim().toLocaleLowerCase();
}

function normalizeScenarioCode(code: string): string {
    return code.trim().toLocaleLowerCase();
}

function createEmptyScenarioIndex(): ScenarioIndex {
    return {
        names: new Set<string>(),
        codes: new Set<string>(),
        mainScenarioGroups: new Set<string>()
    };
}

function getWorkspaceRootUri(): vscode.Uri | undefined {
    return vscode.workspace.workspaceFolders?.[0]?.uri;
}

async function getKnownScenarioIndex(): Promise<ScenarioIndex> {
    const workspaceRootUri = getWorkspaceRootUri();
    if (!workspaceRootUri) {
        return createEmptyScenarioIndex();
    }

    const environment = projectLibraryEnvironment();
    const sharedGroups = await loadProjectLibraryGroups(environment.workspaceRoots, environment.scanRoots);
    const workspaceRoot = workspaceRootUri.toString();
    const now = Date.now();
    if (
        scenarioIndexCache &&
        scenarioIndexCache.workspaceRoot === workspaceRoot &&
        now - scenarioIndexCache.loadedAt < SCENARIO_INDEX_CACHE_TTL_MS
    ) {
        scenarioIndexCache.index.mainScenarioGroups = new Set(sharedGroups
            .filter(group => group.sections.some(section => section !== 'standalone')).map(group => group.name));
        return scenarioIndexCache.index;
    }

    const catalog = await scanWorkspaceForScenarioCatalog(workspaceRootUri);
    const index = createEmptyScenarioIndex();
    for (const testInfo of catalog.all) {
        index.names.add(normalizeScenarioName(testInfo.name));
        if (typeof testInfo.scenarioCode === 'string' && testInfo.scenarioCode.trim().length > 0) {
            index.codes.add(normalizeScenarioCode(testInfo.scenarioCode));
        }
        if (typeof testInfo.tabName === 'string' && testInfo.tabName.trim().length > 0 && testInfo.tabName !== 'Ungrouped') {
            index.mainScenarioGroups.add(testInfo.tabName.trim());
        }
    }
    for (const group of sharedGroups) {
        if (group.sections.some(section => section !== 'standalone')) { index.mainScenarioGroups.add(group.name); }
    }

    scenarioIndexCache = {
        workspaceRoot,
        loadedAt: now,
        index
    };
    return index;
}

function rememberScenarioInIndex(scenarioName: string, scenarioCode?: string, mainScenarioGroup?: string): void {
    const workspaceRootUri = getWorkspaceRootUri();
    if (!workspaceRootUri) {
        return;
    }

    const workspaceRoot = workspaceRootUri.toString();
    const normalizedName = normalizeScenarioName(scenarioName);
    const normalizedCode = (scenarioCode || '').trim()
        ? normalizeScenarioCode(scenarioCode || '')
        : undefined;
    const normalizedGroup = (mainScenarioGroup || '').trim();

    if (!scenarioIndexCache || scenarioIndexCache.workspaceRoot !== workspaceRoot) {
        const nextIndex = createEmptyScenarioIndex();
        nextIndex.names.add(normalizedName);
        if (normalizedCode) {
            nextIndex.codes.add(normalizedCode);
        }
        if (normalizedGroup) {
            nextIndex.mainScenarioGroups.add(normalizedGroup);
        }
        scenarioIndexCache = {
            workspaceRoot,
            loadedAt: Date.now(),
            index: nextIndex
        };
        return;
    }

    scenarioIndexCache.index.names.add(normalizedName);
    if (normalizedCode) {
        scenarioIndexCache.index.codes.add(normalizedCode);
    }
    if (normalizedGroup) {
        scenarioIndexCache.index.mainScenarioGroups.add(normalizedGroup);
    }
    scenarioIndexCache.loadedAt = Date.now();
}

function applyScenarioLanguage(templateContent: string, language: ScenarioLanguage): string {
    return templateContent.replace(/#language:\s*(en|ru)\b/g, `#language: ${language}`);
}

function buildDriveMainScenarioBlock(language: ScenarioLanguage, testClientAlias: string): string {
    const localizedBlock = DRIVE_MAIN_SCENARIO_BLOCK
        .split('\n')
        .map(line => applyPreferredStepKeyword(line, language))
        .join('\n');

    return replaceAllLiteral(localizedBlock, 'TestClientAlias_Placeholder', testClientAlias);
}

function applyMainScenarioDriveBlock(
    templateContent: string,
    includeDriveBlock: boolean,
    language: ScenarioLanguage,
    testClientAlias: string
): string {
    const block = includeDriveBlock ? buildDriveMainScenarioBlock(language, testClientAlias) : '';
    return templateContent.replace('    DriveMainScenarioBlock_Placeholder', block);
}

async function maybeAutoAddScenarioToFavorites(
    config: vscode.WorkspaceConfiguration,
    scenarioUri: vscode.Uri
): Promise<void> {
    const shouldAutoAdd = config.get<boolean>('phaseSwitcher.autoAddNewScenariosToFavorites', true);
    if (!shouldAutoAdd) {
        return;
    }
    const added = await vscode.commands.executeCommand<boolean>('kotTestToolkit._addScenarioFavoriteByUri', scenarioUri);
    if (added) {
        return;
    }

    await vscode.commands.executeCommand('kotTestToolkit.refreshPhaseSwitcherFromCreate');
    await vscode.commands.executeCommand<boolean>('kotTestToolkit._addScenarioFavoriteByUri', scenarioUri);
}

/**
 * Обработчик команды создания вложенного сценария.
 * Запрашивает имя, код, папку, создает папку с кодом, файл scen.yaml и папку files.
 * @param context Контекст расширения для доступа к ресурсам (шаблонам).
 */
export async function handleCreateNestedScenario(
    context: vscode.ExtensionContext,
    options: CreateNestedScenarioOptions = {}
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const config = workspaceSettings.getConfiguration('kotTestToolkit');
    const newScenarioDefaults = getNewScenarioDefaults(config);
    const newScenarioLanguage = getConfiguredScenarioLanguage(config);
    const knownScenarioIndex = createEmptyScenarioIndex();
    const knownScenarioNames = knownScenarioIndex.names;
    const knownScenarioCodes = knownScenarioIndex.codes;
    console.log("[Cmd:createNestedScenario] Starting...");
    let prefilledName = '';
    const editor = vscode.window.activeTextEditor;
    // Попытка предзаполнить имя из активного редактора
    if (editor) {
        try {
            const position = editor.selection.active;
            const line = editor.document.lineAt(position.line);
            const lineMatch = line.text.match(/^\s*(?:And|И|Допустим)\s+(.*)/i);
            if (lineMatch && lineMatch[1]) {
                prefilledName = lineMatch[1].trim();
            }
        } catch (e) {
            console.warn("[Cmd:createNestedScenario] Could not get prefilled name from editor:", e);
        }
    }

    // 1. Запрос имени
    const name = await kotUi.showInputBox({
        prompt: t('Enter nested scenario name'),
        value: prefilledName,
        ignoreFocusOut: true,
        validateInput: value => {
            const trimmedValue = value?.trim();
            if (!trimmedValue) {
                return t('Name cannot be empty');
            }
            if (knownScenarioNames.has(normalizeScenarioName(trimmedValue))) {
                return t('Scenario name "{0}" already exists.', trimmedValue);
            }
            return null;
        }
    });
    // Если пользователь нажал Escape или не ввел имя
    if (name === undefined) { console.log("[Cmd:createNestedScenario] Cancelled at name input."); return; }
    const discovered = await getKnownScenarioIndex();
    discovered.names.forEach(value => knownScenarioNames.add(value));
    discovered.codes.forEach(value => knownScenarioCodes.add(value));
    const trimmedName = name.trim();
    if (knownScenarioNames.has(normalizeScenarioName(trimmedName))) {
        kotUi.showErrorMessage(t('Scenario name "{0}" already exists.', trimmedName));
        return;
    }

    // 3. Определение пути по умолчанию для диалога выбора папки
    let defaultDialogUri: vscode.Uri | undefined;
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (workspaceFolders?.length) { // Проверяем, что воркспейс открыт
        const workspaceRootUri = workspaceFolders[0].uri;
        // Путь по умолчанию из настроек
        const defaultSubPath = getScenarioScanRootPath();
        try {
            defaultDialogUri = resolveConfiguredYamlSourceDirectoryUri(workspaceRootUri, defaultSubPath);
            // console.log(`[Cmd:createNestedScenario] Default dialog path set to: ${defaultDialogUri.fsPath}`);
        } catch (error) {
            console.error(`[Cmd:createNestedScenario] Error constructing default path URI: ${error}`);
            defaultDialogUri = workspaceRootUri; // Откат к корню при ошибке
        }
    }

    // 4. Запрос пути для создания сценария (родительской папки)
    const folderUris = await kotUi.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true, // Разрешаем выбор только папок
        canSelectMany: false, // Только одну папку
        openLabel: t('Select folder'),
        title: t('Select parent folder for nested scenario'),
        defaultUri: defaultDialogUri // Начинаем с пути по умолчанию
    });
    // Если пользователь не выбрал папку
    if (!folderUris || folderUris.length === 0) { console.log("[Cmd:createNestedScenario] Cancelled at folder selection."); return; }
    const baseFolderUri = folderUris[0]; // Выбранная родительская папка

    const workspaceRoot = getWorkspaceRootUri();
    if (!workspaceRoot) { await kotUi.showErrorMessage(t('No workspace folder is open.')); return; }
    const code = await promptForNewTestCode(context, baseFolderUri, { prompt: 'Enter scenario numeric code (digits only)', numericOnly: true, existingCodes: [...knownScenarioCodes] });
    if (!code) { return; }
    const trimmedCode = code.code;
    if (knownScenarioCodes.has(normalizeScenarioCode(trimmedCode))) {
        kotUi.showErrorMessage(t('Scenario code "{0}" already exists.', trimmedCode));
        return;
    }

    newScenarioDefaults.systemFunctions = (await getProjectScenarioDefaults(baseFolderUri)).systemFunctions;
    const selectedSystemFunction = await promptForSystemFunction(t, newScenarioDefaults);
    if (!selectedSystemFunction) {
        console.log("[Cmd:createNestedScenario] Cancelled at system function selection.");
        return;
    }

    const scenarioHeaderValues = await promptForScenarioHeaderValues(
        t,
        newScenarioDefaults,
        selectedSystemFunction,
        newScenarioDefaults.nestedReportLevel2,
        t('Enter report level 2 for nested scenario'), baseFolderUri, code.author
    );
    if (!scenarioHeaderValues) {
        console.log("[Cmd:createNestedScenario] Cancelled at scenario header values prompt.");
        return;
    }

    const scenarioCategory = await promptForScenarioCategory(
        options.existingCategories ?? [],
        t
    );
    if (scenarioCategory === undefined) {
        console.log("[Cmd:createNestedScenario] Cancelled at category prompt.");
        return;
    }

    const creationRoot = projectFormatRoot(baseFolderUri.fsPath);
    const creationFormat = projectFormat(creationRoot);
    const scenarioFormat = await promptForScenarioFormat(config, options, baseFolderUri);
    if (!scenarioFormat) { return; }

    // 5. Создание папок и файла
    const newUid = uuidv4();
    const scenarioFolderUri = vscode.Uri.joinPath(baseFolderUri, trimmedCode); // Итоговая папка: parent/code
    const filesFolderUri = vscode.Uri.joinPath(scenarioFolderUri, 'files'); // Папка для файлов
    const templateUri = vscode.Uri.joinPath(context.extensionUri, 'res', 'scen.yaml'); // Шаблон
    const targetFileUri = vscode.Uri.joinPath(scenarioFolderUri, scenarioFormat === 'native' ? 'meta.yaml' : 'scen.yaml'); // Итоговый файл: parent/code/scen.yaml

    console.log(`[Cmd:createNestedScenario] Target folder: ${scenarioFolderUri.fsPath}`);
    // console.log(`[Cmd:createNestedScenario] Template path: ${templateUri.fsPath}`);

    try {
        await code.claim(baseFolderUri, async () => {
            assertProjectFormatUnchanged(creationRoot, creationFormat);
            await fs.mkdir(scenarioFolderUri.fsPath);
            // Создаем пустую папку files
            await vscode.workspace.fs.createDirectory(filesFolderUri);

            // Читаем шаблон
            const templateBytes = await vscode.workspace.fs.readFile(templateUri);
            const templateContent = Buffer.from(templateBytes).toString('utf-8');

            const templateWithDefaults = applyManagedScenarioHeaderDefaults(
                templateContent,
                scenarioHeaderValues
            );
            // Заменяем плейсхолдеры
            const finalContent = applyCreationResponsible(applyScenarioLanguage(
                applyTemplateReplacements(templateWithDefaults, {
                    Name_Placeholder: escapeYamlDoubleQuotedString(trimmedName),
                    Code_Placeholder: escapeYamlDoubleQuotedString(trimmedCode),
                    UID_Placeholder: escapeYamlDoubleQuotedString(newUid)
                }),
                newScenarioLanguage
            ), scenarioHeaderValues.responsible ?? '');

            // Записываем новый файл
            const storedContent = await writeCreatedScenario(targetFileUri, finalContent, scenarioFormat);
            await registerCreatedProjectScenario(targetFileUri, storedContent, { category: scenarioCategory });
            rememberScenarioInIndex(trimmedName, trimmedCode);
        });

        console.log(`[Cmd:createNestedScenario] Success! Created: ${targetFileUri.fsPath}`);
        kotUi.showInformationMessage(t('Nested scenario "{0}" ({1}) has been created successfully!', trimmedName, trimmedCode));

        // Открываем созданный файл в редакторе
        const editorUri = scenarioFormat === 'native' ? vscode.Uri.joinPath(scenarioFolderUri, 'scen.feature') : targetFileUri;
        const doc = await vscode.workspace.openTextDocument(editorUri);
        await vscode.window.showTextDocument(doc);

        // Обновляем Test Manager
        await vscode.commands.executeCommand('kotTestToolkit.refreshPhaseSwitcherFromCreate');
        await maybeAutoAddScenarioToFavorites(config, targetFileUri);

    } catch (error: any) {
        console.error("[Cmd:createNestedScenario] Error:", error);
        kotUi.showErrorMessage(t('Error creating nested scenario: {0}', error.message || String(error)));
    }
}


/**
 * Обработчик команды создания главного сценария.
 * Запрашивает имя и код, создает папку по коду, scen.yaml, test/code.yaml и files.
 * @param context Контекст расширения для доступа к ресурсам (шаблонам).
 */
export async function handleCreateMainScenario(
    context: vscode.ExtensionContext,
    seed?: unknown
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const config = workspaceSettings.getConfiguration('kotTestToolkit');
    const newScenarioDefaults = getNewScenarioDefaults(config);
    const newScenarioLanguage = getConfiguredScenarioLanguage(config);
    const includeDriveBlock = config.get<boolean>('assembleScript.showDriveFeatures', false);
    const knownScenarioIndex = createEmptyScenarioIndex();
    const knownScenarioNames = knownScenarioIndex.names;
    const knownScenarioCodes = knownScenarioIndex.codes;
    const knownMainScenarioGroups = knownScenarioIndex.mainScenarioGroups;
    console.log("[Cmd:createMainScenario] Starting...");
    // 1. Запрос имени
    const name = await kotUi.showInputBox({
        prompt: t('Enter main scenario name'),
        ignoreFocusOut: true,
        validateInput: value => {
            const trimmedValue = value?.trim();
            if (!trimmedValue) {
                return t('Name cannot be empty');
            }
            if (/[/\\:*\?"<>|]/.test(trimmedValue)) {
                return t('Name contains invalid characters');
            }
            if (knownScenarioNames.has(normalizeScenarioName(trimmedValue))) {
                return t('Scenario name "{0}" already exists.', trimmedValue);
            }
            return null;
        }
    });
    if (name === undefined) { console.log("[Cmd:createMainScenario] Cancelled at name input."); return; }
    const discovered = await getKnownScenarioIndex();
    discovered.names.forEach(value => knownScenarioNames.add(value));
    discovered.codes.forEach(value => knownScenarioCodes.add(value));
    discovered.mainScenarioGroups.forEach(value => knownMainScenarioGroups.add(value));
    const trimmedName = name.trim();
    if (knownScenarioNames.has(normalizeScenarioName(trimmedName))) {
        kotUi.showErrorMessage(t('Scenario name "{0}" already exists.', trimmedName));
        return;
    }
    // 2. Определение пути по умолчанию для диалога выбора папки
    let defaultDialogUri: vscode.Uri | undefined;
    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (workspaceFolders?.length) {
        defaultDialogUri = await getDefaultMainScenarioDirectory(config);
    }

    // 3. Запрос пути для создания (родительской папки)
    const folderUris = await kotUi.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
        openLabel: t('Select folder'),
        title: t('Select parent folder for main scenario'),
        defaultUri: defaultDialogUri
    });
    if (!folderUris || folderUris.length === 0) { console.log("[Cmd:createMainScenario] Cancelled at folder selection."); return; }
    const baseFolderUri = folderUris[0];

    const workspaceRoot = getWorkspaceRootUri();
    if (!workspaceRoot) { await kotUi.showErrorMessage(t('No workspace folder is open.')); return; }
    const code = await promptForNewTestCode(context, baseFolderUri, { prompt: 'Enter main scenario code', initialValue: trimmedName, existingCodes: [...knownScenarioCodes] });
    if (!code) { return; }
    const trimmedCode = code.code;
    if (knownScenarioCodes.has(normalizeScenarioCode(trimmedCode))) {
        kotUi.showErrorMessage(t('Scenario code "{0}" already exists.', trimmedCode));
        return;
    }

    // 2. Запрос имени вкладки/фазы
    const tabName = resolveMainScenarioGroupSeed(seed)
        ?? await promptForMainScenarioGroup(t, knownMainScenarioGroups);
    if (tabName === undefined) { console.log("[Cmd:createMainScenario] Cancelled at tab name input."); return; }
    const trimmedTabName = tabName.trim();

    // 3. Запрос порядка сортировки (необязательно)
    const orderStr = await kotUi.showInputBox({
        prompt: t('Enter order within the group'),
        placeHolder: t('Optional'),
        ignoreFocusOut: true,
        validateInput: value => (!value || /^\d+$/.test(value.trim())) ? null : t('Must be an integer or empty')
    });
    // Если пользователь нажал Esc, orderStr будет undefined. Если ввел и стер - пустая строка.
    if (orderStr === undefined) { console.log("[Cmd:createMainScenario] Cancelled at order input."); return; }
    // Сохраняем как строку (или пустую строку) для замены плейсхолдера
    const orderForTemplate = orderStr?.trim() || ""; // Если пусто, плейсхолдер заменится на пустую строку

    newScenarioDefaults.systemFunctions = (await getProjectScenarioDefaults(baseFolderUri)).systemFunctions;
    const selectedSystemFunction = await promptForSystemFunction(t, newScenarioDefaults);
    if (!selectedSystemFunction) {
        console.log("[Cmd:createMainScenario] Cancelled at system function selection.");
        return;
    }

    let scenarioHeaderValues = await promptForScenarioHeaderValues(
        t,
        newScenarioDefaults,
        selectedSystemFunction,
        newScenarioDefaults.mainReportLevel2,
        t('Enter report level 2 for main scenario'), baseFolderUri, code.author
    );
    if (!scenarioHeaderValues) {
        console.log("[Cmd:createMainScenario] Cancelled at scenario header values prompt.");
        return;
    }

    const selectedEtalonBaseValues = await promptForSelectedEtalonBaseValues(
        t,
        context,
        scenarioHeaderValues.userProfile
    );
    if (!selectedEtalonBaseValues) {
        console.log("[Cmd:createMainScenario] Cancelled at reference infobase prompt.");
        return;
    }
    scenarioHeaderValues = {
        ...scenarioHeaderValues,
        userProfile: selectedEtalonBaseValues.userProfile
    };

    const creationRoot = projectFormatRoot(baseFolderUri.fsPath);
    const creationFormat = projectFormat(creationRoot);
    const scenarioFormat = await promptForScenarioFormat(config, seed, baseFolderUri);
    if (!scenarioFormat) { return; }

    // 4. Подготовка путей и UID
    const mainUid = uuidv4();
    const testRandomUid = uuidv4();
    const scenarioFolderUri = vscode.Uri.joinPath(baseFolderUri, trimmedCode);
    const testFolderUri = vscode.Uri.joinPath(scenarioFolderUri, 'test');
    const filesFolderUri = vscode.Uri.joinPath(scenarioFolderUri, 'files');
    const testTemplateUri = vscode.Uri.joinPath(context.extensionUri, 'res', 'test.yaml'); // Шаблон теста
    const mainTemplateUri = vscode.Uri.joinPath(context.extensionUri, 'res', 'main.yaml'); // Шаблон основного файла
    const testTargetFileUri = vscode.Uri.joinPath(testFolderUri, `${trimmedCode}.yaml`);
    const mainTargetFileUri = vscode.Uri.joinPath(scenarioFolderUri, scenarioFormat === 'native' ? 'meta.yaml' : 'scen.yaml');

    console.log(`[Cmd:createMainScenario] Target folder: ${scenarioFolderUri.fsPath}`);
    // console.log(`[Cmd:createMainScenario] Test template: ${testTemplateUri.fsPath}`);
    // console.log(`[Cmd:createMainScenario] Main template: ${mainTemplateUri.fsPath}`);

    try {
        await code.claim(baseFolderUri, async () => {
            assertProjectFormatUnchanged(creationRoot, creationFormat);
            await fs.mkdir(scenarioFolderUri.fsPath);
            // Создаем папку сценария и вложенные папки test и files (рекурсивно)
            await vscode.workspace.fs.createDirectory(testFolderUri);
            await vscode.workspace.fs.createDirectory(filesFolderUri);

            // --- Создаем тестовый файл ---
            const testTemplateBytes = await vscode.workspace.fs.readFile(testTemplateUri);
            const testTemplateContent = Buffer.from(testTemplateBytes).toString('utf-8');
            const testFinalContent = applyTemplateReplacements(testTemplateContent, {
                Name_Placeholder: escapeYamlDoubleQuotedString(trimmedName),
                Code_Placeholder: escapeYamlDoubleQuotedString(trimmedCode),
                UID_Placeholder: escapeYamlDoubleQuotedString(mainUid),
                Random_UID: escapeYamlDoubleQuotedString(testRandomUid),
                ModelDBName_Placeholder: escapeYamlDoubleQuotedString(selectedEtalonBaseValues.baseName),
                ModelDBId_Placeholder: escapeYamlDoubleQuotedString(selectedEtalonBaseValues.baseId),
                UserProfile_Placeholder: escapeYamlDoubleQuotedString(scenarioHeaderValues.userProfile)
            });
            await vscode.workspace.fs.writeFile(testTargetFileUri, Buffer.from(testFinalContent, 'utf-8'));
            console.log(`[Cmd:createMainScenario] Created test file: ${testTargetFileUri.fsPath} with reference infobase: ${selectedEtalonBaseValues.baseId}`);


            // --- Создаем основной файл сценария ---
            const mainTemplateBytes = await vscode.workspace.fs.readFile(mainTemplateUri);
            const mainTemplateContent = Buffer.from(mainTemplateBytes).toString('utf-8');
            const mainTemplateWithDefaults = applyManagedScenarioHeaderDefaults(
                mainTemplateContent,
                scenarioHeaderValues
            );
            const mainFinalContent = applyCreationResponsible(applyMainScenarioDriveBlock(
                applyScenarioLanguage(
                    applyTemplateReplacements(mainTemplateWithDefaults, {
                        Name_Placeholder: escapeYamlDoubleQuotedString(trimmedName),
                        Code_Placeholder: escapeYamlDoubleQuotedString(trimmedCode),
                        UID_Placeholder: escapeYamlDoubleQuotedString(mainUid),
                        Phase_Placeholder: escapeYamlDoubleQuotedString(trimmedTabName),
                        Order_Placeholder: orderForTemplate
                    }),
                    newScenarioLanguage
                ),
                includeDriveBlock,
                newScenarioLanguage,
                scenarioHeaderValues.userProfile
            ), scenarioHeaderValues.responsible ?? '');
            const storedContent = await writeCreatedScenario(mainTargetFileUri, mainFinalContent, scenarioFormat);
            await registerCreatedProjectScenario(mainTargetFileUri, storedContent, {
                main: true, groupName: trimmedTabName,
                ...(orderForTemplate ? { order: Number(orderForTemplate) } : {})
            });
            rememberScenarioInIndex(trimmedName, trimmedCode, trimmedTabName);
        });
        console.log(`[Cmd:createMainScenario] Created main scenario file: ${mainTargetFileUri.fsPath}`);

        kotUi.showInformationMessage(t('Main scenario "{0}" has been created successfully!', trimmedName));
        // Открываем основной созданный файл
        const editorUri = scenarioFormat === 'native' ? vscode.Uri.joinPath(scenarioFolderUri, 'scen.feature') : mainTargetFileUri;
        const doc = await vscode.workspace.openTextDocument(editorUri);
        await vscode.window.showTextDocument(doc);

        // Обновляем Test Manager
        await vscode.commands.executeCommand('kotTestToolkit.refreshPhaseSwitcherFromCreate');
        await maybeAutoAddScenarioToFavorites(config, mainTargetFileUri);

    } catch (error: any) {
        console.error("[Cmd:createMainScenario] Error:", error);
        kotUi.showErrorMessage(t('Error creating main scenario: {0}', error.message || String(error)));
    }
}
