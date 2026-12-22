import { launcherEnabled, registrationConsent } from './infobaseMode';
import { kotWorkspace, kotWindow, assertKotPath, hasKotInteraction } from './kotInteraction';
import { getDriveLaunchModes } from './driveLaunchVariables';
import { projectFormat } from './projectFormat';
﻿import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as path from 'path';
import * as fs from 'fs'; 
import * as os from 'os';
import { createHash, randomUUID } from 'node:crypto';
import { VanessaExecutionHighlighter } from './vanessaControlHighlighting';
import { buildVanessaFailureHover } from './vanessaFailureHover';
import type { VanessaControlFailure, VanessaControlSession } from './vanessaControlSession';
import type { VanessaResultStepSource } from './vanessaControlStepResults';
import { applyVanessaManualDebugOverlay, VanessaDebugClientStore, writeVanessaDebugRuntimeJson,
    type VanessaDebugClientSelection, type VanessaDebugRuntimeJson } from './vanessaDebugClients';
import type { DebugClientConfigurationUi } from './vanessaDebugClientConfiguration';
import { readScenarioInfo, scanWorkspaceForScenarioCatalog, resolveScanDirFsPath } from './workspaceScanner';
import { mapWithConcurrencyLimit, yieldBackgroundWork } from './boundedConcurrency';
import { assertProjectMetadataSaved, assertProjectOrderingSourcesSaved, projectLibraryEnvironment, projectedProjectScenario, persistProjectMetadata } from './projectLibraryIntegration';
import { applyCachedProjectScenarioMetadata, cacheProjectLibrarySnapshot, getCachedProjectLibrarySnapshot, createProjectLibraryStore, loadProjectLibraryOwnedGroups, reloadProjectScenarioMetadata, remapProjectScenarioMetadata, renameProjectLibraryGroup, resolveProjectLibraryRoot, resolveProjectEntityIdentity } from './projectLibraryMetadata';
import { projectEntityKey, type ProjectGroup, type ProjectSection } from './projectLibraryStore';
import { ProjectGroupDisplayOrder, projectGroupDisplayKey, type ProjectDisplayGroup } from './projectGroupDisplayOrder';
import { TestInfo } from './types';
import { LazyScenarioCatalog } from './lazyScenarioCatalog';
import { findExportScenarioBuildCallers } from './scenarioBuildDependencies';
import {
    areScenarioCatalogEntriesEqual,
    buildScenarioCatalog,
    removeScenarioFromCatalogByUri,
    ScenarioDirectoryIndex,
    type ScenarioCatalog,
    upsertScenarioInCatalog
} from './scenarioCatalog';
import {
    resolveScenarioRenameTarget,
    resolveScenarioTarget,
    type ScenarioTarget
} from './scenarioIdentity';
import {
    applyScenarioRuntimeRenamePlanToRecord,
    buildUniqueCaseInsensitiveNameLookup,
    getScenarioRuntimeKey,
    migrateLegacyScenarioValues,
    migrateLegacySelectionStates,
    planDisabledScenarioTestFileMoves,
    projectScenarioBuildSelection,
    projectCompilerScenarioSelection,
    type CompilerScenarioSelection,
    remapRuntimeKey,
    resolveConfirmedScenarioRuntimeRenames,
    resolveScenarioRuntimeTarget,
    resolveUniqueRuntimeKeyByName,
    validateEnabledScenarioKeys,
    type DisabledScenarioTestFileMovePlan,
    type ScenarioRuntimeKey,
    type ScenarioRuntimeRenamePlan,
    type ScenarioRuntimeTarget
} from './scenarioRuntimeIdentity';
import type { ActiveYamlParametersProfile, YamlParameter } from './yamlParametersManager';
import { selectCompilerBuildSources, type CompilerBuildSource } from './compilerBuildSourceSelection';
import { collectCompilerBuildPreflightIssues, type CompilerBuildPreflightIssue } from './compilerBuildPreflight';
import { captureCompilerBuildInputs, invalidateCompilerBuildManifest, publishCompilerBuildManifest, readCompilerBuildManifest, readCompilerBuildManifestArtifacts, type CompilerBuildCapturedInputs } from './compilerBuildManifestStore';
import { fingerprintCompilerBuildArtifact, verifyCompilerBuildManifest } from './compilerBuildManifest';
import { prepareCompilerControlMappingContext } from './vanessaControlSourceMapping';
import type { VanessaYamlBuild } from './vanessaControlYaml';
import { getScenarioCallKeyword, getScenarioLanguageForDocument } from './gherkinLanguage';
import { isScenarioYamlFile, isProcessYamlFile } from './yamlValidator';
import { findFileByName } from './navigationUtils';
import { getFeatureNestedScenarioContextAtLine } from './featureNestedScenarioUtils';
import {
    buildFileInfobaseConnectionArgument,
    buildInfobaseConnectionArgument,
    describeInfobaseConnection,
    getFileInfobasePath,
    isHostAccessibleFileInfobasePath,
    isServerInfobaseConnection,
    isWindowsAbsolutePath,
    normalizeInfobaseConnectionIdentity,
    normalizeInfobaseReference,
    parseInfobaseConnectionString
} from './oneCInfobaseConnection';
import {
    canUseEtalonBaseDtFileAsDefaultUri,
    findEtalonBaseByIdOrName,
    loadEtalonBasesFromFile,
    resolveEtalonBaseDtFilePath,
    resolveModelDbSettingsFilePathFromParameters
} from './etalonBases';
import type {
    EnsureSharedStartupInfobaseResult,
    SharedStartupInfobaseAuthentication
} from './startupInfobase';
import { getScenarioScanRootPath, resolveProcessScanRootFsPath } from './scenarioScanRoot';
import { parseYamlSectionFieldValues } from './yamlHeaderFields';
import { buildDirectSpawnCommand } from './directProcessLaunch';
import { managedVanessaCommandParts, withVanessaAuthoringLanguageDefault, withVanessaMcpStartupCompatibility } from './vanessaControlLaunch';
import type { VanessaManagedRunRequest, VanessaManagedRunResult, VanessaRunInfobase } from './vanessaControlManagedRun';
import { fileIdentity, type FileTailCheckpoint, readCheckedFileTail, readFileTail, readFileTailSync } from './fileTailReader';
import { formatProcessCommandForDisplay } from './processCommandDisplay';
import { applyPreparedFileWrites } from './preparedFileWrites';
import type { ScenarioIdentityChangeResult } from './scenarioPropertyIdentity';
import { deleteScenarioDefinition, type DefinitionDeletionReferenceServices } from './projectDefinitionDeletion';
import { createDeferredLoader } from './deferredLoader';
import { collectScenarioArtifactPaths, resolveWorkspaceOwnedPath } from './workspaceArtifactPath';
import { isVanessaRunFeatureCopy } from './vanessaRunFeatureCopy';
import {
    areScenarioNamesEqual,
    extractFailedStepDetails,
    extractFailedStep,
    extractFailedSummaryFromLogLine,
    extractFeatureLineNumberFromRunLogLine,
    extractFeaturePathFromRunLogLine,
    extractLastStepLocation,
    extractRunLogStep,
    extractScenarioNameFromRunLogLine,
    isFailedStepLogLine,
    isRunLogDiagnosticLine,
    splitVanessaLogBatch,
    isRunLogStepCompatibleWithFeatureLine
} from './vanessaRunLog';
import {
    applyAdditionalVanessaParameters,
    applyGlobalVanessaVariables,
    getVanessaParameterAliases,
    getJsonValueAtPointer,
    setJsonValueAtPointer,
    type AdditionalLaunchVanessaParameter,
    type JsonValue
} from './vanessaLaunchJson';
import {
    planNestedScenarioRenameInChunks,
    planScenarioIdentityRename,
    updateScenarioDisplayNameInScenarioContent,
    updateScenarioDisplayNameInTestConfigContent
} from './scenarioYamlMutations';
import { compareVanessaVersions, extractVanessaVersionFromChangelog, getVanessaChangelogPath, resolveWorkspaceSettingPath } from './vanessaVersion';
import { parseScenarioDescriptor } from './scenarioDescriptor';
import { nativeDocumentTextMatchesFileText } from './scenarioNativeDocumentSnapshot';
import { ScenarioRelationshipIndex } from './scenarioRelationshipIndex';
import type { ScenarioRelationshipService } from './scenarioRelationshipService';
import type { TestManagerStatusFilterService } from './testManagerStatusFilter';
import {
    compiledScenarioResourcesFromFeaturePath
} from './scenarioFilesModel';
import type { ScenarioFilesService } from './scenarioFilesService';
import {
    parseScenarioFilesMessage,
    type ScenarioFilesMessage
} from './scenarioFilesWebviewProtocol';
import type { CompiledScenarioResources, StepLibraryItem } from './stepLibraryModel';
import type { StandaloneFeatureService } from './standaloneFeatureService';
import type { StandaloneFeatureSnapshot } from './standaloneFeatureModel';
import { StandaloneFeatureController, getStandaloneFeatureLabels, type StandaloneFeatureControllerOptions } from './standaloneFeatureController';
import { ensureStandaloneFeatureTestClientInfobase, targetStandaloneFeatureLaunchJson } from './standaloneFeatureLaunch';
import type { CheckProjectLibraries } from './projectLibraryPreflight';
import { planCompilerBuildJobs, runCompilerBuildJobs, mergeCompilerBuildOutputs } from './compilerBuildRuntime';
import { writeCompilerBuildReport, aggregateCompilerJUnit, upgradeCompilerReportFileLinks } from './compilerBuildReport';
import { normalizeBuildParameterKey, getCompilerBuildParameterValue, getEffectiveCompilerLibraries, getEffectiveVanessaFolder, findCompilerBuildParameter, resolveCompilerPath } from './compilerBuildParameters';
import { collectDisabledProcessSettingsFiles, collectDisabledScenarioSettingsFiles, adaptNestedProcessFilters } from './compilerProcessSelection';
import { parseCompilerSourceMap, findCompilerSourceLocation, extractCompilerFeatureScenarioUids, extractCompilerFeatureProcessCodes, parseCompilerJUnit } from './compilerArtifacts';
import { canEmbedCompilerProcess } from './compilerProcesses';
import { getCompilerScenarioBody } from './scenarioCompilerSyntax';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

const loadInfobaseManager = createDeferredLoader(
    () => import('./infobaseManager.js')
);
const loadInfobasePicker = createDeferredLoader(
    () => import('./infobasePicker.js')
);
const loadStartupInfobase = createDeferredLoader(
    () => import('./startupInfobase.js')
);
const loadOneCPlatform = createDeferredLoader(
    () => import('./oneCPlatform.js')
);
const loadSharedStartupPlatform = createDeferredLoader(
    () => import('./sharedStartupPlatform.js')
);

// --- Вспомогательная функция для Nonce ---
function getNonce(): string {
    let text = '';
    const possible = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let i = 0; i < 32; i++) {
        text += possible.charAt(Math.floor(Math.random() * possible.length));
    }
    return text;
}

interface CompletionMarker {
    filePath: string; 
    successContent?: string;
    waitForNonEmptyContent?: boolean;
    checkIntervalMs?: number; 
    timeoutMs?: number; 
}

interface Execute1CProcessOptions {
    completionMarker?: CompletionMarker;
    trackAsBuildProcess?: boolean;
    outputChannel?: vscode.OutputChannel;
}

class BuildCancelledError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'BuildCancelledError';
    }
}

interface ScenarioBuildArtifact {
    scenarioKey: ScenarioRuntimeKey;
    scenarioName: string;
    sourceUri: vscode.Uri;
    featurePath?: string;
    jsonPath?: string;
    combinedJsonPath?: string;
    builtAt: number;
}

type VanessaJsonVariant = 'original' | 'combined';

interface ScenarioRunState {
    featurePath?: string;
    compiledFeatureUri?: string;
    scenarioFilesRootUri?: string;
    jsonPath?: string;
    combinedJsonPath?: string;
    stale: boolean;
    runStatus: 'idle' | 'running' | 'passed' | 'failed';
    runMessage?: string;
    runUpdatedAt?: number;
    activeRunLogPath?: string;
    activeRunSource?: 'internal' | 'tracked';
    trackedRunCount?: number;
    canSwitchTrackedRun: boolean;
    blocksControls?: boolean;
    progressCurrentLine?: number;
    progressTotalLines?: number;
    progressPercent?: number;
    progressIteration?: number;
    hasRunLog: boolean;
    canOpenRunLog: boolean;
    canWatchLiveLog: boolean;
    canRun: boolean;
    sharedScenarioNames?: string[];
}

interface FeatureLineCountCacheEntry {
    lineCount: number;
    lines: readonly string[];
    mtimeMs: number;
    size: number;
}

interface ScenarioExecutionState {
    scenarioName: string;
    status: 'running' | 'passed' | 'failed';
    updatedAt: number;
    message?: string;
    runLogPath?: string;
    currentLine?: number;
    progress?: { completed: number; total?: number };
}

interface ScenarioLaunchContext {
    scenarioName: string;
    targetKind: 'feature' | 'json';
    targetPath: string;
    launchMode: 'builtIn' | 'template';
    updatedAt: number;
}

interface MainScenarioSelectionSnapshot {
    total: number;
    enabledKeys: ScenarioRuntimeKey[];
    disabledKeys: ScenarioRuntimeKey[];
    enabledNames: string[];
    disabledNames: string[];
    isolatedDisabledKeys: ScenarioRuntimeKey[];
    enabledKeyByName: Record<string, ScenarioRuntimeKey>;
}

interface BuildScenarioFilterDecision {
    key: 'Exceptscenario' | null;
    codes: string[];
}

interface LegacyTemporarilyMovedTestFile {
    scenarioName: string;
    sourceUri: vscode.Uri;
    temporaryUri: vscode.Uri;
}

interface LegacyTemporarilyMovedTestFilesResult {
    temporaryRootUri: vscode.Uri | null;
    movedFiles: LegacyTemporarilyMovedTestFile[];
    mode: Exclude<DisabledScenarioTestFileMovePlan['mode'], 'none'> | null;
}

interface FavoriteScenarioEntry {
    uri: string;
    name: string;
    scenarioCode?: string;
}

interface FavoriteQuickPickItem extends vscode.QuickPickItem {
    favorite: FavoriteScenarioEntry;
}

interface ScenarioArtifactQuickPickItem extends vscode.QuickPickItem {
    scenarioKey: ScenarioRuntimeKey;
}

interface PhaseSwitcherWebviewTestInfo {
    scenarioKey: ScenarioRuntimeKey;
    name: string;
    relativePath: string;
    order?: number;
    scenarioCode?: string;
    yamlFileUriString: string;
    kind?: 'scenario' | 'process';
    projectRoot?: string;
    groupId?: string;
    entityKey?: string;
}

interface MainScenarioSelectionStateStorageV2 {
    version: 2;
    byKey: Record<ScenarioRuntimeKey, boolean>;
}

interface ScenarioCustomInfobaseStorageV2 {
    version: 2;
    byKey: Record<ScenarioRuntimeKey, string>;
}

interface LiveRunLogWatcherState {
    scenarioKey: ScenarioRuntimeKey;
    scenarioName: string;
    runLogPath: string;
    outputChannel: vscode.OutputChannel;
    timer: NodeJS.Timeout;
    lastLength: number;
    pendingTail: string;
    missingFileNotified: boolean;
    isPolling: boolean;
}

interface LiveFeatureStepTrackerState {
    inTechnicalDetails?: boolean;
    session?: VanessaControlSession;
    exportVisit?: { child: VanessaResultStepSource; lastChild: boolean };
    previousCallerLine?: number;
    returnedExports?: Set<number>;
    scenarioKey: ScenarioRuntimeKey;
    scenarioName: string;
    runLogPath: string;
    timer: NodeJS.Timeout;
    startOffset: number;
    lastLength: number;
    pendingTail: string;
    pendingPoll?: Promise<void>;
    featurePathFromLog?: string;
    currentFeaturePathFromLog?: string;
    currentScenarioNameFromLog?: string;
    featureLineVisitCounts: Map<string, number>;
}

interface ExternalTrackedRunState {
    checkpoint?: FileTailCheckpoint;
    pendingBytes?: Buffer;
    failureBlock?: string[];
    externalRun?: { generation: number; runId: string };
    inTechnicalDetails?: boolean;
    scenarioKey: ScenarioRuntimeKey;
    scenarioName: string;
    expectedScenarioName?: string;
    runLogPath: string;
    runLogKey: string;
    origin: 'manual' | 'autoDetected';
    timer: NodeJS.Timeout | null;
    startOffset: number;
    lastLength: number;
    pendingTail: string;
    isPolling: boolean;
    status: 'idle' | 'running' | 'passed' | 'failed';
    updatedAt: number;
    message?: string;
    featurePathFromLog?: string;
    currentFeaturePathFromLog?: string;
    currentScenarioNameFromLog?: string;
    latestFeaturePath?: string;
    latestFeatureLineNumber?: number;
    latestFeatureIteration?: number;
    featureLineVisitCounts: Map<string, number>;
    failureSummary?: string;
    failureDetails?: string;
    failureStepDescription?: string;
}

interface ScenarioDisplayedRunState {
    status: 'idle' | 'running' | 'passed' | 'failed';
    message?: string;
    updatedAt?: number;
    runLogPath?: string;
    source?: 'internal' | 'tracked';
    progressCurrentLine?: number;
    progressTotalLines?: number;
    progressPercent?: number;
    progressIteration?: number;
}

interface RunningFeatureStepHighlight {
    exportCall?: boolean;
    scenarioKey: ScenarioRuntimeKey;
    scenarioName: string;
    featurePath: string;
    featurePathCompareKey: string;
    featureLineNumber: number;
    iteration: number;
    completedFeatureLineNumbers: Set<number>;
    updatedAt: number;
}

interface FailedFeatureStepHighlight {
    scenarioKey: ScenarioRuntimeKey;
    scenarioName: string;
    featurePath: string;
    featurePathCompareKey: string;
    featureLineNumber: number;
    failureSummary?: string;
    failureDetails?: string;
    failureStepDescription?: string;
    runLogPath?: string;
    updatedAt: number;
}

interface VanessaInfobaseCandidate {
    pointer: Array<string | number>;
    value: string;
    extractedPath: string;
    isConnectionString: boolean;
}

interface JsonStringPointerCandidate {
    pointer: Array<string | number>;
    key: string;
    value: string;
}

interface VanessaLaunchContext {
    startupInfobasePath: string;
    scenarioInfobasePath: string;
    vaParamsJsonPath: string;
    jsonWasPatched: boolean;
}

interface VanessaInfobaseAuthentication {
    username: string;
    password: string;
}

interface VanessaInfobasePreparationPlan {
    targetInfobasePath: string;
    source: 'lastSelected' | 'json' | 'existing' | 'create';
    createNewInfobase: boolean;
    recreateExistingInfobase?: boolean;
    launcherRegistrationName?: string;
    restoreDtPath?: string;
    updateConfiguration?: {
        kind: 'sourceDirectory' | 'cfFile';
        sourcePath: string;
    };
}

interface VanessaRuntimeLogSnapshot {
    identity: string;
    retryRead?: boolean;
    runLogPath: string;
    lastMtimeMs: number;
    lastSize: number;
    startupFreshUpdateCount: number;
    lastFreshActivityAt: number;
}

type VanessaInfobaseSource = 'jsonOrSettings' | 'lastCustom' | 'newCustom';

interface VanessaLaunchOverlayParameters {
    additionalParameters: AdditionalLaunchVanessaParameter[];
    globalVariables: AdditionalLaunchVanessaParameter[];
}

/**
 * Провайдер для Webview в боковой панели, управляющий переключением тестов и сборкой.
 */
export class PhaseSwitcherProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'kotTestToolkit.phaseSwitcherView';
    private static readonly runVanessaCustomInfobaseCacheKey = 'runVanessa.customInfobaseByScenario';
    private static readonly favoritesCacheKey = 'phaseSwitcher.favoriteScenarios';
    private static readonly favoritesSortModeCacheKey = 'phaseSwitcher.favoriteSortMode';
    private static readonly mainScenarioSelectionStatesCacheKey = 'phaseSwitcher.mainScenarioSelectionStates';
    private _view?: vscode.WebviewView;
    private _lastRunArtifactsWebview?: vscode.Webview;
    private _lastRunArtifactsSignature?: string;
    private _extensionUri: vscode.Uri;
    private _context: vscode.ExtensionContext;

    private readonly _scenarioCatalogState = new LazyScenarioCatalog(
        () => this.loadScenarioCatalog(),
        catalog => this._onDidUpdateScenarioCatalog.fire(catalog)
    );
    private _scenarioDirectoryIndexCache: {
        catalog: ScenarioCatalog;
        scanRootPath: string;
        index: ScenarioDirectoryIndex;
    } | null = null;
    private _lastCompilerBuildReportPath?: string;
    private _compilerBuildPreflightIssues: readonly CompilerBuildPreflightIssue[] = [];
    public checkProjectLibraries?: CheckProjectLibraries;
    private _isBuildInProgress: boolean = false;
    private _isScenarioRepairInProgress: boolean = false;
    private _isScenarioRepairCancelling: boolean = false;
    private _buildCancellationRequested: boolean = false;
    private _activeBuildProcesses: Set<cp.ChildProcess> = new Set();
    private _scenarioBuildArtifacts: Map<ScenarioRuntimeKey, ScenarioBuildArtifact> = new Map();
    private _mcpFeatureRuns = new Set<ScenarioRuntimeKey>();
    private _standaloneFeatureArtifacts: Map<ScenarioRuntimeKey, ScenarioBuildArtifact> = new Map();
    private _standaloneFeatureService: StandaloneFeatureService | null = null;
    private _projectLibraryGroups: readonly ProjectDisplayGroup[] = [];
    private _standaloneFeatureController: StandaloneFeatureController | null = null;
    private readonly _preparingStandaloneFeatureRuns = new Set<string>();
    private readonly _standaloneFeatureRuntimeJsonPaths = new Set<string>();
    private _managedVanessaLogsByPort = new Map<number, { jsonPath: string; logPath: string }>();
    private _vanessaDebugRuntimeFiles = new Map<string, VanessaDebugRuntimeJson>();
    private _vanessaManagedRunner?: (request: VanessaManagedRunRequest) => Promise<VanessaManagedRunResult>;
    private _applyBuiltVanessaSettings?: (settings: NonNullable<VanessaManagedRunRequest['settings']>, isCurrent: () => boolean, filePath: string) => Promise<void>;
    private _staleBuiltScenarioNames: Set<ScenarioRuntimeKey> = new Set();
    private _scenarioExecutionStates: Map<ScenarioRuntimeKey, ScenarioExecutionState> = new Map();
    private _scenarioLastLaunchContexts: Map<ScenarioRuntimeKey, ScenarioLaunchContext> = new Map();
    private _liveRunLogWatchers: Map<ScenarioRuntimeKey, LiveRunLogWatcherState> = new Map();
    private _liveFeatureStepTrackers: Map<ScenarioRuntimeKey, LiveFeatureStepTrackerState> = new Map();
    private _externalTrackedRunsByScenario: Map<ScenarioRuntimeKey, Map<string, ExternalTrackedRunState>> = new Map();
    private _activeTrackedRunKeyByScenario: Map<ScenarioRuntimeKey, string> = new Map();
    private _vanessaRuntimeLogMonitorEnabled: boolean = false;
    private _vanessaRuntimeLogMonitorTimer: NodeJS.Timeout | null = null;
    private _vanessaRuntimeLogMonitorStartedAt: number = Date.now();
    private _vanessaRuntimeLogSnapshots: Map<string, VanessaRuntimeLogSnapshot> = new Map();
    private _vanessaInfobaseAuthCache: Map<string, VanessaInfobaseAuthentication> = new Map();
    private _isVanessaRuntimeLogMonitorPolling: boolean = false;
    private _runningFeatureStepHighlights: Map<ScenarioRuntimeKey, RunningFeatureStepHighlight> = new Map();
    private _failedFeatureStepHighlights: Map<ScenarioRuntimeKey, FailedFeatureStepHighlight> = new Map();
    private _featureExecutionHighlighter!: VanessaExecutionHighlighter;
    private _isRunningFeatureStepAutoFollowEnabled: boolean = true;
    private _runningStepActionVisible = false;
    private _runningFeatureStepRevealGuardByEditorUri: Map<string, number> = new Map();
    private _lastAutoFollowLineByEditorUri: Map<string, number> = new Map();
    private _featureLineCountCache: Map<string, FeatureLineCountCacheEntry> = new Map();
    private _activeScenarioUriForHighlight: vscode.Uri | null = null;
    private _relationshipService: ScenarioRelationshipService | null = null;
    private _relationshipServiceSubscription: vscode.Disposable | null = null;
    private _statusFilterService: Pick<
        TestManagerStatusFilterService,
        'getMode' | 'onDidChangeMode'
    > | null = null;
    private _statusFilterServiceSubscription: { dispose(): void } | null = null;
    private _scenarioFilesService: Pick<ScenarioFilesService,
        | 'listChildren'
        | 'listAttachmentPaths'
        | 'onDidInvalidate'
        | 'openExternal'
        | 'compareMxl'
        | 'openCompiledFeature'
        | 'revealInOs'
        | 'watch'
        | 'prepareDrop'
        | 'appendTransferChunk'
        | 'completeTransfer'
        | 'cancelTransfer'> | null = null;
    private _scenarioAttachmentSearchSubscription: { dispose(): void } | null = null;
    private _scenarioAttachmentSearchGeneration = 0;
    private _scenarioAttachmentSearchPaths: Readonly<Record<string, readonly string[]>> = Object.freeze({});
    private _scenarioArtifactBuildRootPath: string | null = null;
    private _scenarioArtifactBuildRootWatcher: vscode.FileSystemWatcher | null = null;
    private _scenarioArtifactRefreshTimer: NodeJS.Timeout | null = null;
    private readonly _scenarioFileWatches = new Map<string, { dispose(): void }>();
    private readonly _scenarioFileTransfers = new Map<string, {
        readonly itemId: string;
        readonly targetRelativePath: string;
    }>();
    private _startupArtifactsRestoreAttempted: boolean = false;
    private _scenarioArtifactsRefreshPromise: Promise<void> | null = null;
    private _buildOutputChannel: vscode.OutputChannel | undefined;
    private _runOutputChannel: vscode.OutputChannel | undefined;
    private _langOverride: 'System' | 'English' | 'Русский' = 'System';
    private _ruBundle: Record<string, string> | null = null;
    private _mainScenarioSelectionStates: Record<ScenarioRuntimeKey, boolean> | null = null;
    
    private _onDidUpdateScenarioCatalog = new vscode.EventEmitter<ScenarioCatalog | null>();
    public readonly onDidUpdateScenarioCatalog = this._onDidUpdateScenarioCatalog.event;
    private readonly _onDidChangeFavoriteScenarios = new vscode.EventEmitter<void>();
    public readonly onDidChangeFavoriteScenarios = this._onDidChangeFavoriteScenarios.event;
    private readonly _onDidChangeScenarioArtifacts = new vscode.EventEmitter<void>();
    public readonly onDidChangeScenarioArtifacts = this._onDidChangeScenarioArtifacts.event;
    private readonly _onDidChangeBuildState = new vscode.EventEmitter<boolean>();
    public readonly onDidChangeBuildState = this._onDidChangeBuildState.event;
    private _publishedScenarioArtifactSignature = '';
    private _vanessaControlState = { connected: false, busy: false };
    private _externalVanessa?: { session: VanessaControlSession; logPath: () => string | undefined; failedMxlLink?: () => string | undefined };

    public attachVanessaLogMonitor(session: VanessaControlSession, logPath: () => string | undefined, failedMxlLink?: () => string | undefined): void {
        this._externalVanessa = { session, logPath, failedMxlLink };
    }

    public updateVanessaControlState(state: { connected: boolean; busy: boolean }): void {
        if (this._vanessaControlState.connected === state.connected && this._vanessaControlState.busy === state.busy) { return; }
        this._vanessaControlState = { ...state };
        void this._view?.webview.postMessage({ command: 'updateVanessaControlState', ...this._vanessaControlState });
    }

    public getScenarioCatalog(): ScenarioCatalog | null {
        return this._scenarioCatalogState.isDirty ? null : this._scenarioCatalogState.current;
    }

    public getScenarioDefinitions(name: string): readonly TestInfo[] {
        return this.getScenarioCatalog()?.byName.get(name) || [];
    }

    public resolveCompiledScenarioKeysForUri(uri: vscode.Uri): readonly string[] {
        if (uri.scheme !== 'file') {
            return [];
        }
        const activePath = this.normalizeFilePathForComparison(uri.fsPath);
        if (!activePath) {
            return [];
        }
        const keys = new Set<string>();
        for (const artifact of this._scenarioBuildArtifacts.values()) {
            const featurePath = artifact.featurePath?.trim();
            if (featurePath && this.normalizeFilePathForComparison(featurePath) === activePath) {
                keys.add(artifact.scenarioKey);
            }
        }
        return Object.freeze([...keys]);
    }

    private _definitionReferenceServices?: DefinitionDeletionReferenceServices;

    public setDefinitionReferenceServices(services: DefinitionDeletionReferenceServices): void {
        this._definitionReferenceServices = services;
    }

    public attachRelationshipService(service: ScenarioRelationshipService): void {
        this._relationshipServiceSubscription?.dispose();
        this._relationshipService = service;
        this._relationshipServiceSubscription = service.onDidChangeState(() => {
            this.sendRelationshipStateToWebview();
        });
        this._context.subscriptions.push(this._relationshipServiceSubscription);
        const candidateUri = vscode.window.activeTextEditor?.document?.uri;
        const shouldHighlight = !!(
            candidateUri
            && this.shouldUseUriForAffectedScenarioHighlight(candidateUri)
        );
        this._activeScenarioUriForHighlight = shouldHighlight ? candidateUri! : null;
        service.handleActiveEditorChanged(this._activeScenarioUriForHighlight ?? undefined);
        this.sendRelationshipStateToWebview();
    }

    public attachStatusFilterService(service: Pick<
        TestManagerStatusFilterService,
        'getMode' | 'onDidChangeMode'
    >): void {
        this._statusFilterServiceSubscription?.dispose();
        this._statusFilterService = service;
        this._statusFilterServiceSubscription = service.onDidChangeMode(event => {
            if (!this._view?.webview) {
                return;
            }
            this._view.webview.postMessage({
                command: 'updateStatusFilter',
                statusFilter: event.mode
            });
        });
        this._context.subscriptions.push(this._statusFilterServiceSubscription);
    }

    public attachScenarioFilesService(service: NonNullable<PhaseSwitcherProvider['_scenarioFilesService']>): void {
        this.disposeScenarioFileUiState();
        this._scenarioAttachmentSearchSubscription?.dispose();
        this._scenarioFilesService = service;
        this._scenarioAttachmentSearchSubscription = service.onDidInvalidate(() => {
            void this.sendScenarioAttachmentSearchPathsToWebview();
        });
        this._context.subscriptions.push(this._scenarioAttachmentSearchSubscription);
    }

    public isFailedFeatureLine(documentUri: vscode.Uri, lineIndex: number): boolean {
        if (lineIndex < 0 || documentUri.scheme !== 'file') {
            return false;
        }

        const featurePathCompareKey = this.normalizeFilePathForComparison(documentUri.fsPath);
        if (!featurePathCompareKey) {
            return false;
        }

        const featureLineNumber = lineIndex + 1;
        for (const highlight of this._failedFeatureStepHighlights.values()) {
            if (highlight.featurePathCompareKey !== featurePathCompareKey) {
                continue;
            }
            if (highlight.featureLineNumber === featureLineNumber) {
                return true;
            }
        }

        return false;
    }

    public setScenarioRepairInProgress(inProgress: boolean, cancelling: boolean = false): void {
        const nextCancelling = inProgress ? cancelling : false;
        if (this._isScenarioRepairInProgress === inProgress && this._isScenarioRepairCancelling === nextCancelling) {
            return;
        }

        this._isScenarioRepairInProgress = inProgress;
        this._isScenarioRepairCancelling = nextCancelling;
        if (this._view?.webview) {
            this._view.webview.postMessage({
                command: 'scenarioRepairStateChanged',
                inProgress,
                cancelling: this._isScenarioRepairCancelling
            });
        }
    }

    public setScenarioRepairCancelling(cancelling: boolean): void {
        if (!this._isScenarioRepairInProgress) {
            return;
        }
        if (this._isScenarioRepairCancelling === cancelling) {
            return;
        }
        this._isScenarioRepairCancelling = cancelling;
        if (this._view?.webview) {
            this._view.webview.postMessage({
                command: 'scenarioRepairStateChanged',
                inProgress: true,
                cancelling: this._isScenarioRepairCancelling
            });
        }
    }

    public ensureFreshScenarioCatalog(): Promise<ScenarioCatalog> {
        return this._scenarioCatalogState.ensureLoaded();
    }

    public handleScenarioScanRootChanged(): void {
        void this.refreshFromExternalStateChange({ refreshCache: true });
    }

    public async refreshFromExternalStateChange(options?: { refreshCache?: boolean; changedSourceUris?: readonly vscode.Uri[] }): Promise<void> {
        const changedSources = options?.changedSourceUris ?? [];
        // Conversions bypass editor saves and may remove the old definition and its call graph.
        const affectedBeforeRefresh = changedSources.length ? this.collectScenarioNamesWithCallers(changedSources.flatMap(uri => [
            ...this.getScenarioNamesRelatedToUri(uri), ...this.getScenarioNamesByArtifactSourceUri(uri)
        ])) : new Set<string>();
        const refreshCache = options?.refreshCache !== false;
        if (refreshCache) {
            this.invalidateScenarioCatalog(true);
        }

        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (refreshCache && workspaceRootUri) {
            await this.ensureFreshScenarioCatalog();
            await this.refreshScenarioBuildArtifactsFromDisk(workspaceRootUri);
        }

        if (changedSources.length) {
            this.markBuiltArtifactsAsStale([...affectedBeforeRefresh, ...changedSources.flatMap(uri => [
                ...this.getScenarioNamesRelatedToUri(uri), ...this.getScenarioNamesByArtifactSourceUri(uri)
            ])]);
            this.sendRunArtifactsStateToWebview();
        }

        // After a scan-root change the active editor may now qualify (or stop qualifying)
        // for highlighting — re-evaluate without waiting for a new editor-change event.
        this.handleActiveEditorChanged(vscode.window.activeTextEditor);

        if (this._view?.visible) {
            await this._sendInitialState(this._view.webview);
        }
    }

    public async refreshProjectLibraryMetadata(): Promise<void> {
        const catalog = await this.ensureFreshScenarioCatalog();
        const env = projectLibraryEnvironment();
        const projected = await reloadProjectScenarioMetadata([...catalog.byUri.values()], env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved);
        if (this.getScenarioCatalog() === catalog) { this.publishScenarioCatalog(buildScenarioCatalog(projected)); }
        await this._standaloneFeatureService?.refreshProjectMetadata();
        await this.refreshFromExternalStateChange({ refreshCache: false });
    }

    private getScanDirAbsolutePath(): string | null {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            return null;
        }
        return this.normalizeFsPathForComparison(resolveScanDirFsPath(workspaceFolders[0].uri));
    }

    private isInCompilerScanRoots(filePath: string): boolean {
        const scenarioRoot = this.getScanDirAbsolutePath();
        const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
        const processRoot = workspaceRoot && typeof resolveProcessScanRootFsPath === 'function'
            ? this.normalizeFsPathForComparison(resolveProcessScanRootFsPath(workspaceRoot)) : null;
        return Boolean((scenarioRoot && this.isPathInside(scenarioRoot, filePath)) || (processRoot && this.isPathInside(processRoot, filePath)));
    }

    private normalizeFsPathForComparison(targetPath: string): string {
        const resolvedPath = path.resolve(targetPath);
        try {
            const realpathNative = fs.realpathSync.native;
            const canonicalPath = typeof realpathNative === 'function'
                ? realpathNative(resolvedPath)
                : fs.realpathSync(resolvedPath);
            return process.platform === 'win32'
                ? canonicalPath.toLowerCase()
                : canonicalPath;
        } catch {
            return process.platform === 'win32'
                ? resolvedPath.toLowerCase()
                : resolvedPath;
        }
    }

    private isPathInside(parentPath: string, candidatePath: string): boolean {
        const parentForCompare = this.normalizeFsPathForComparison(parentPath);
        const candidateForCompare = this.normalizeFsPathForComparison(candidatePath);

        if (parentForCompare === candidateForCompare) {
            return true;
        }
        return candidateForCompare.startsWith(`${parentForCompare}${path.sep}`);
    }

    private areUrisEqual(left: vscode.Uri, right: vscode.Uri): boolean {
        if (left.scheme === 'file' && right.scheme === 'file') {
            return this.normalizeFsPathForComparison(left.fsPath) === this.normalizeFsPathForComparison(right.fsPath);
        }
        return left.toString() === right.toString();
    }

    private areOptionalUrisEqual(left: vscode.Uri | null, right: vscode.Uri | null): boolean {
        if (!left && !right) {
            return true;
        }
        if (!left || !right) {
            return false;
        }
        return this.areUrisEqual(left, right);
    }

    private stripWrappingQuotes(value: string): string {
        const trimmed = value.trim();
        if (trimmed.length < 2) {
            return trimmed;
        }

        const startsWithDoubleQuote = trimmed.startsWith('"') && trimmed.endsWith('"');
        const startsWithSingleQuote = trimmed.startsWith("'") && trimmed.endsWith("'");
        if (startsWithDoubleQuote || startsWithSingleQuote) {
            return trimmed.slice(1, -1).trim();
        }

        return trimmed;
    }

    private normalizeFilePathForComparison(rawPath: string): string | null {
        const unquotedPath = this.stripWrappingQuotes(rawPath);
        if (!unquotedPath) {
            return null;
        }

        if (/^file:\/\//i.test(unquotedPath)) {
            try {
                return this.normalizeFilePathForComparison(vscode.Uri.parse(unquotedPath).fsPath);
            } catch {
                // Fall back to regular handling below.
            }
        }

        const isWindowsAbsolutePath = /^[a-zA-Z]:[\\/]/.test(unquotedPath);
        const isWindowsUncPath = /^\\\\/.test(unquotedPath) || /^\/\//.test(unquotedPath);
        if (isWindowsAbsolutePath || isWindowsUncPath) {
            return unquotedPath
                .replace(/\//g, '\\')
                .toLowerCase();
        }

        const normalized = path.normalize(path.resolve(unquotedPath));
        return process.platform === 'win32'
            ? normalized.toLowerCase()
            : normalized;
    }

    private areFeaturePathsEquivalentForTracking(expectedPath: string, currentPath: string): boolean {
        const normalizedExpected = this.normalizeFilePathForComparison(expectedPath);
        const normalizedCurrent = this.normalizeFilePathForComparison(currentPath);
        if (normalizedExpected && normalizedCurrent && normalizedExpected === normalizedCurrent) {
            return true;
        }

        const expectedUnquoted = this.stripWrappingQuotes(expectedPath);
        const currentUnquoted = this.stripWrappingQuotes(currentPath);
        if (!expectedUnquoted || !currentUnquoted) {
            return false;
        }

        const expectedBaseName = path.basename(expectedUnquoted, path.extname(expectedUnquoted));
        const currentBaseName = path.basename(currentUnquoted, path.extname(currentUnquoted));
        const normalizedExpectedBase = this.normalizeScenarioLookupKey(expectedBaseName);
        const normalizedCurrentBase = this.normalizeScenarioLookupKey(currentBaseName);
        if (!normalizedExpectedBase || !normalizedCurrentBase) {
            return false;
        }
        return normalizedExpectedBase === normalizedCurrentBase;
    }

    private getRunLogTrackingKey(runLogPath: string): string {
        const normalized = this.normalizeFilePathForComparison(runLogPath);
        if (normalized) {
            return normalized;
        }
        const resolved = path.resolve(this.stripWrappingQuotes(runLogPath));
        return process.platform === 'win32'
            ? resolved.toLowerCase()
            : resolved;
    }

    private getTrackedRunsMapForScenario(
        scenarioKey: ScenarioRuntimeKey,
        options?: { createIfMissing?: boolean }
    ): Map<string, ExternalTrackedRunState> | undefined {
        const existing = this._externalTrackedRunsByScenario.get(scenarioKey);
        if (existing || !options?.createIfMissing) {
            return existing;
        }
        const created = new Map<string, ExternalTrackedRunState>();
        this._externalTrackedRunsByScenario.set(scenarioKey, created);
        return created;
    }

    private getActiveTrackedRunForScenario(scenarioKey: ScenarioRuntimeKey): ExternalTrackedRunState | undefined {
        const runKey = this._activeTrackedRunKeyByScenario?.get(scenarioKey);
        if (!runKey) {
            return undefined;
        }
        return this.getTrackedRunsMapForScenario(scenarioKey)?.get(runKey);
    }

    private isTrackedRunSelectedForScenario(scenarioKey: ScenarioRuntimeKey): boolean {
        return !!this.getActiveTrackedRunForScenario(scenarioKey);
    }

    private getTrackedRunCountForScenario(scenarioKey: ScenarioRuntimeKey): number {
        return this.getTrackedRunsMapForScenario(scenarioKey)?.size || 0;
    }

    private remapUriAfterRename(
        trackedUri: vscode.Uri,
        oldUri: vscode.Uri,
        newUri: vscode.Uri
    ): vscode.Uri | null {
        if (trackedUri.scheme !== 'file' || oldUri.scheme !== 'file' || newUri.scheme !== 'file') {
            return null;
        }

        const trackedPath = path.resolve(trackedUri.fsPath);
        const oldPath = path.resolve(oldUri.fsPath);
        const newPath = path.resolve(newUri.fsPath);

        const normalizeForCompare = (value: string): string =>
            process.platform === 'win32' ? value.toLowerCase() : value;

        const trackedForCompare = normalizeForCompare(trackedPath);
        const oldForCompare = normalizeForCompare(oldPath);

        if (trackedForCompare === oldForCompare) {
            return vscode.Uri.file(newPath);
        }

        if (!this.isPathInside(oldPath, trackedPath)) {
            return null;
        }

        const relativePath = path.relative(oldPath, trackedPath);
        const remappedPath = path.join(newPath, relativePath);
        return vscode.Uri.file(remappedPath);
    }

    private isAffectedMainScenarioHighlightEnabled(): boolean {
        if (this._relationshipService) {
            return this._relationshipService.getState().enabled;
        }
        return workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<boolean>('phaseSwitcher.highlightAffectedMainScenarios', true);
    }

    private isRelatedScenarioFilterEnabled(): boolean {
        return workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<boolean>('phaseSwitcher.filterRelatedScenarios', false);
    }

    private isMainScenario(testInfo: TestInfo | undefined): boolean {
        return testInfo?.hasTestSettings === true;
    }

    private getMainScenariosFromCatalog(): TestInfo[] {
        return (this.getScenarioCatalog()?.all ?? []).filter(info => this.isMainScenario(info));
    }

    private readStoredMainScenarioSelectionStates(): {
        legacyByName: Record<string, boolean>;
        currentByKey: Record<ScenarioRuntimeKey, boolean>;
        isVersion2: boolean;
    } {
        if (this._mainScenarioSelectionStates) {
            return {
                legacyByName: {},
                currentByKey: { ...this._mainScenarioSelectionStates },
                isVersion2: true
            };
        }

        const raw = this._context.workspaceState.get<unknown>(
            PhaseSwitcherProvider.mainScenarioSelectionStatesCacheKey,
            {}
        );
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { legacyByName: {}, currentByKey: {}, isVersion2: false };
        }

        const candidate = raw as Partial<MainScenarioSelectionStateStorageV2>;
        if (candidate.version === 2
            && candidate.byKey
            && typeof candidate.byKey === 'object'
            && !Array.isArray(candidate.byKey)) {
            const currentByKey: Record<ScenarioRuntimeKey, boolean> = {};
            for (const [key, state] of Object.entries(candidate.byKey)) {
                const trimmedKey = key.trim();
                if (trimmedKey && typeof state === 'boolean') {
                    currentByKey[trimmedKey] = state;
                }
            }
            this._mainScenarioSelectionStates = currentByKey;
            return { legacyByName: {}, currentByKey: { ...currentByKey }, isVersion2: true };
        }

        const legacyByName: Record<string, boolean> = {};
        for (const [name, state] of Object.entries(raw)) {
            const trimmedName = name.trim();
            if (trimmedName && typeof state === 'boolean') {
                legacyByName[trimmedName] = state;
            }
        }
        return { legacyByName, currentByKey: {}, isVersion2: false };
    }

    private async saveMainScenarioSelectionStates(
        states: Record<ScenarioRuntimeKey, boolean>
    ): Promise<void> {
        const normalized: Record<ScenarioRuntimeKey, boolean> = {};
        for (const [key, state] of Object.entries(states)) {
            const trimmedKey = key.trim();
            if (trimmedKey) {
                normalized[trimmedKey] = !!state;
            }
        }

        this._mainScenarioSelectionStates = normalized;
        const stored: MainScenarioSelectionStateStorageV2 = {
            version: 2,
            byKey: normalized
        };
        await this._context.workspaceState.update(
            PhaseSwitcherProvider.mainScenarioSelectionStatesCacheKey,
            stored
        );
    }

    private async getMainScenarioSelectionStates(
        mainScenarios?: TestInfo[]
    ): Promise<Record<ScenarioRuntimeKey, boolean>> {
        const scenarios = mainScenarios ?? this.getMainScenariosFromCatalog();
        const stored = this.readStoredMainScenarioSelectionStates();
        const next = migrateLegacySelectionStates(
            buildScenarioCatalog(scenarios),
            stored.legacyByName,
            stored.currentByKey
        );
        const persistedKeys = Object.keys(stored.currentByKey);
        const nextKeys = Object.keys(next);
        const shouldPersist = !stored.isVersion2
            || persistedKeys.length !== nextKeys.length
            || nextKeys.some(key => stored.currentByKey[key] !== next[key]);

        if (shouldPersist) {
            await this.saveMainScenarioSelectionStates(next);
        }

        return next;
    }

    private async updateMainScenarioSelectionStates(
        states: Record<ScenarioRuntimeKey, boolean>
    ): Promise<void> {
        if (!states || typeof states !== 'object') {
            return;
        }

        const scenarios = this.getMainScenariosFromCatalog();
        if (scenarios.length === 0) {
            return;
        }

        const next = await this.getMainScenarioSelectionStates(scenarios);
        let changed = false;
        for (const scenarioInfo of scenarios) {
            const scenarioKey = getScenarioRuntimeKey(scenarioInfo);
            if (!Object.prototype.hasOwnProperty.call(states, scenarioKey)) {
                continue;
            }

            const nextState = !!states[scenarioKey];
            if (next[scenarioKey] === nextState) {
                continue;
            }
            next[scenarioKey] = nextState;
            changed = true;
        }

        if (!changed) {
            return;
        }

        await this.saveMainScenarioSelectionStates(next);
    }

    private async removeMainScenarioSelectionStatesForUris(uris: readonly vscode.Uri[]): Promise<void> {
        if (uris.length === 0) {
            return;
        }
        const stored = this.readStoredMainScenarioSelectionStates();
        const states = stored.isVersion2
            ? stored.currentByKey
            : await this.getMainScenarioSelectionStates();
        let changed = false;
        for (const key of Object.keys(states)) {
            let scenarioUri: vscode.Uri;
            try {
                scenarioUri = vscode.Uri.parse(key);
            } catch {
                continue;
            }
            if (!uris.some(uri => this.areUrisEqual(uri, scenarioUri)
                || (uri.scheme === 'file'
                    && scenarioUri.scheme === 'file'
                    && this.isPathInside(uri.fsPath, scenarioUri.fsPath)))) {
                continue;
            }
            delete states[key];
            changed = true;
        }
        if (changed) {
            await this.saveMainScenarioSelectionStates(states);
        }
    }

    private captureMainScenarioSelectionStatesForRename(
        catalog: ScenarioCatalog | null
    ): Record<ScenarioRuntimeKey, boolean> | null {
        const stored = this.readStoredMainScenarioSelectionStates();
        if (stored.isVersion2) {
            return stored.currentByKey;
        }
        if (!catalog) {
            return null;
        }
        const mainCatalog = buildScenarioCatalog(catalog.all.filter(scenario => this.isMainScenario(scenario)));
        return migrateLegacySelectionStates(mainCatalog, stored.legacyByName, {});
    }

    private async applyMainScenarioSelectionRenamePlan(
        states: Readonly<Record<ScenarioRuntimeKey, boolean>> | null,
        plan: ScenarioRuntimeRenamePlan
    ): Promise<void> {
        if (!states) {
            return;
        }
        const affected = [...plan.remappedKeys.keys(), ...plan.removedKeys]
            .some(key => Object.prototype.hasOwnProperty.call(states, key));
        if (!affected) {
            return;
        }
        await this.saveMainScenarioSelectionStates(
            applyScenarioRuntimeRenamePlanToRecord(states, plan)
        );
    }

    private applyScenarioRuntimeRenamePlan(
        plan: ScenarioRuntimeRenamePlan,
        refreshedCatalog: ScenarioCatalog
    ): void {
        let changed = false;
        for (const removedKey of plan.removedKeys) {
            changed = this.disposeScenarioRuntimeKey(removedKey) || changed;
        }
        for (const [oldKey, newKey] of plan.remappedKeys) {
            const hadRuntimeState = this.getKnownScenarioRuntimeKeys().has(oldKey);
            const scenarioInfo = refreshedCatalog.byUri.get(newKey);
            const artifact = this._scenarioBuildArtifacts.get(oldKey);
            if (artifact) {
                this._scenarioBuildArtifacts.delete(oldKey);
                this._scenarioBuildArtifacts.set(newKey, {
                    ...artifact,
                    scenarioKey: newKey,
                    scenarioName: scenarioInfo?.name || artifact.scenarioName,
                    sourceUri: scenarioInfo?.yamlFileUri || vscode.Uri.parse(newKey)
                });
            }
            if (this._staleBuiltScenarioNames.delete(oldKey)) {
                this._staleBuiltScenarioNames.add(newKey);
            }
            this._scenarioExecutionStates = remapRuntimeKey(this._scenarioExecutionStates, oldKey, newKey);
            this._scenarioLastLaunchContexts = remapRuntimeKey(this._scenarioLastLaunchContexts, oldKey, newKey);
            this._liveRunLogWatchers = remapRuntimeKey(this._liveRunLogWatchers, oldKey, newKey);
            this._liveFeatureStepTrackers = remapRuntimeKey(this._liveFeatureStepTrackers, oldKey, newKey);
            this._externalTrackedRunsByScenario = remapRuntimeKey(this._externalTrackedRunsByScenario, oldKey, newKey);
            this._activeTrackedRunKeyByScenario = remapRuntimeKey(this._activeTrackedRunKeyByScenario, oldKey, newKey);
            this._runningFeatureStepHighlights = remapRuntimeKey(this._runningFeatureStepHighlights, oldKey, newKey);
            this._failedFeatureStepHighlights = remapRuntimeKey(this._failedFeatureStepHighlights, oldKey, newKey);
            const nextScenarioName = scenarioInfo?.name;
            const executionState = this._scenarioExecutionStates.get(newKey);
            if (executionState && nextScenarioName) {
                executionState.scenarioName = nextScenarioName;
            }
            const launchContext = this._scenarioLastLaunchContexts.get(newKey);
            if (launchContext && nextScenarioName) {
                launchContext.scenarioName = nextScenarioName;
            }
            const records = [
                this._liveRunLogWatchers.get(newKey),
                this._liveFeatureStepTrackers.get(newKey),
                this._runningFeatureStepHighlights.get(newKey),
                this._failedFeatureStepHighlights.get(newKey)
            ];
            records.forEach(record => {
                if (record) {
                    record.scenarioKey = newKey;
                    if (nextScenarioName) {
                        record.scenarioName = nextScenarioName;
                    }
                }
            });
            this._externalTrackedRunsByScenario.get(newKey)?.forEach(record => {
                record.scenarioKey = newKey;
                if (nextScenarioName) {
                    record.scenarioName = nextScenarioName;
                }
            });
            changed = hadRuntimeState || changed;
        }
        if (changed) {
            this.sendRunArtifactsStateToWebview();
        }
    }

    private getKnownScenarioRuntimeKeys(): Set<ScenarioRuntimeKey> {
        return new Set<ScenarioRuntimeKey>([
            ...this._scenarioBuildArtifacts.keys(),
            ...this._scenarioExecutionStates.keys(),
            ...this._scenarioLastLaunchContexts.keys(),
            ...this._liveRunLogWatchers.keys(),
            ...this._liveFeatureStepTrackers.keys(),
            ...this._externalTrackedRunsByScenario.keys(),
            ...this._activeTrackedRunKeyByScenario.keys(),
            ...this._runningFeatureStepHighlights.keys(),
            ...this._failedFeatureStepHighlights.keys()
        ]);
    }

    private disposeScenarioRuntimeKey(scenarioKey: ScenarioRuntimeKey): boolean {
        const hadState = this.getKnownScenarioRuntimeKeys().has(scenarioKey);
        this._scenarioBuildArtifacts.delete(scenarioKey);
        this._staleBuiltScenarioNames.delete(scenarioKey);
        this._scenarioExecutionStates.delete(scenarioKey);
        this._scenarioLastLaunchContexts.delete(scenarioKey);
        this.stopFeatureStepTracker(scenarioKey);
        this.clearFailedFeatureStepHighlight(scenarioKey);
        this.clearTrackedRunLogWatchersForScenario(scenarioKey);
        this.stopLiveRunLogWatcher(scenarioKey, { disposeChannel: true });
        this._activeTrackedRunKeyByScenario.delete(scenarioKey);
        this._runningFeatureStepHighlights.delete(scenarioKey);
        this._failedFeatureStepHighlights.delete(scenarioKey);
        return hadState;
    }

    private async getMainScenarioSelectionSnapshotForBuild(): Promise<MainScenarioSelectionSnapshot> {
        const mainScenarios = this.getMainScenariosFromCatalog();
        const selectionStates = await this.getMainScenarioSelectionStates(mainScenarios);
        return projectScenarioBuildSelection(mainScenarios, selectionStates);
    }

    private buildScenarioFilterDecision(snapshot: CompilerScenarioSelection): BuildScenarioFilterDecision {
        if (snapshot.total === 0 || snapshot.disabledCodes.length === 0) {
            return { key: null, codes: [] };
        }

        // ScenarioFilter traverses nested definitions and is OR-ed with settings filters.
        // Only ExceptScenario unconditionally excludes an unchecked root setting.
        return {
            key: 'Exceptscenario',
            codes: snapshot.disabledCodes
        };
    }

    private applyScenarioFilterToBuildParameters(
        parameters: YamlParameter[],
        decision: BuildScenarioFilterDecision
    ): YamlParameter[] {
        const filteredParameters = parameters.filter(parameter => {
            const key = normalizeBuildParameterKey(parameter.key || '');
            return key !== 'exceptscenario' && key !== 'scenariofilter';
        });

        if (!decision.key || decision.codes.length === 0) {
            return filteredParameters;
        }

        const value = decision.codes.join(';');
        return [
            ...filteredParameters,
            {
                key: decision.key,
                value
            }
        ];
    }

    private isLegacyDisabledTestsMoveOnBuildEnabled(): boolean {
        return workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<boolean>('legacy.enableDisabledTestsDirectoryMoveOnBuild', false);
    }

    private getLegacyDisabledTestsTempRootUri(workspaceRootUri: vscode.Uri): vscode.Uri {
        const workspaceNameRaw = path.basename(workspaceRootUri.fsPath).trim();
        const workspaceNameSafe = (workspaceNameRaw || 'workspace').replace(/[^A-Za-z0-9._-]+/g, '_');
        const runToken = `${Date.now()}_${Math.floor(Math.random() * 1_000_000)}`;
        return vscode.Uri.file(
            path.join(os.tmpdir(), 'kot-test-toolkit', 'legacy-disabled-tests', workspaceNameSafe, runToken)
        );
    }

    private async uriExists(uri: vscode.Uri): Promise<boolean> {
        try {
            await vscode.workspace.fs.stat(uri);
            return true;
        } catch {
            return false;
        }
    }

    private async collectScenarioTestYamlFiles(scenarioInfo: TestInfo): Promise<vscode.Uri[]> {
        const testDirectoryUri = vscode.Uri.joinPath(vscode.Uri.file(path.dirname(scenarioInfo.yamlFileUri.fsPath)), 'test');
        let entries: [string, vscode.FileType][];
        try {
            entries = await vscode.workspace.fs.readDirectory(testDirectoryUri);
        } catch {
            return [];
        }

        return entries
            .filter(([entryName, entryType]) => entryType === vscode.FileType.File && /\.yaml$/i.test(entryName))
            .map(([entryName]) => vscode.Uri.joinPath(testDirectoryUri, entryName));
    }

    private async reserveLegacyTemporaryTargetUri(targetUri: vscode.Uri): Promise<vscode.Uri> {
        if (!(await this.uriExists(targetUri))) {
            return targetUri;
        }

        const directoryPath = path.dirname(targetUri.fsPath);
        const extension = path.extname(targetUri.fsPath) || '.yaml';
        const baseName = path.basename(targetUri.fsPath, extension);
        const timestamp = Date.now();

        for (let index = 1; index <= 1000; index++) {
            const candidate = vscode.Uri.file(
                path.join(directoryPath, `${baseName}.kot_legacy_disabled_${timestamp}_${index}${extension}`)
            );
            if (!(await this.uriExists(candidate))) {
                return candidate;
            }
        }

        throw new Error(this.t('Unable to allocate temporary path for disabled test file move: {0}', targetUri.fsPath));
    }

    private async temporarilyMoveDisabledScenarioTestFilesForBuild(
        workspaceRootUri: vscode.Uri,
        disabledScenarioKeys: ScenarioRuntimeKey[],
        outputChannel: vscode.OutputChannel,
        requiredIsolationKeys: readonly ScenarioRuntimeKey[] = [],
        scenarioSettingsRoot?: string
    ): Promise<LegacyTemporarilyMovedTestFilesResult> {
        const movePlan = planDisabledScenarioTestFileMoves(
            this.isLegacyDisabledTestsMoveOnBuildEnabled(),
            disabledScenarioKeys,
            requiredIsolationKeys
        );
        if (movePlan.mode === 'none') {
            return {
                temporaryRootUri: null,
                movedFiles: [],
                mode: null
            };
        }

        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return {
                temporaryRootUri: null,
                movedFiles: [],
                mode: null
            };
        }

        const temporaryRootUri = this.getLegacyDisabledTestsTempRootUri(workspaceRootUri);
        const movedFiles: LegacyTemporarilyMovedTestFile[] = [];

        try {
            const settingsByUid = new Map<string, vscode.Uri[]>();
            if (scenarioSettingsRoot) {
                const uids = movePlan.scenarioKeys.map(key => catalog.byUri.get(key)?.uid).filter((uid): uid is string => !!uid);
                for (const setting of await collectDisabledScenarioSettingsFiles(scenarioSettingsRoot, uids)) {
                    const files = settingsByUid.get(setting.scenarioUid) ?? [];
                    files.push(vscode.Uri.file(setting.filePath)); settingsByUid.set(setting.scenarioUid, files);
                }
            }
            await vscode.workspace.fs.createDirectory(temporaryRootUri);
            for (const scenarioKey of movePlan.scenarioKeys) {
                const scenarioInfo = catalog.byUri.get(scenarioKey);
                if (!scenarioInfo) {
                    continue;
                }
                const scenarioName = scenarioInfo.name;

                const testYamlFiles = scenarioSettingsRoot && scenarioInfo.uid
                    ? settingsByUid.get(scenarioInfo.uid.trim().toLowerCase()) ?? []
                    : await this.collectScenarioTestYamlFiles(scenarioInfo);
                if (testYamlFiles.length === 0) {
                    continue;
                }

                const relativeSegments = scenarioInfo.relativePath
                    .split('/')
                    .map(segment => segment.trim())
                    .filter(segment => segment.length > 0);
                const targetDirectoryUri = vscode.Uri.joinPath(temporaryRootUri, ...relativeSegments, 'test');
                await vscode.workspace.fs.createDirectory(targetDirectoryUri);

                for (const sourceUri of testYamlFiles) {
                    if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.toString() === sourceUri.toString())) {
                        throw new Error(this.t('Save selected compiler sources before building: {0}', sourceUri.fsPath));
                    }
                    const preferredTargetUri = vscode.Uri.joinPath(targetDirectoryUri, path.basename(sourceUri.fsPath));
                    const temporaryUri = await this.reserveLegacyTemporaryTargetUri(preferredTargetUri);
                    await vscode.workspace.fs.rename(sourceUri, temporaryUri, { overwrite: false });
                    movedFiles.push({
                        scenarioName,
                        sourceUri,
                        temporaryUri
                    });
                }
            }
        } catch (error: any) {
            await this.restoreTemporarilyMovedDisabledScenarioFiles(temporaryRootUri, movedFiles, outputChannel);
            const failureMessage = movePlan.mode === 'legacy'
                ? this.t('Failed to move disabled test files in legacy mode: {0}', error?.message || String(error))
                : this.t('Failed to isolate disabled same-name scenario test files before build: {0}', error?.message || String(error));
            throw new Error(failureMessage);
        }

        return {
            temporaryRootUri,
            movedFiles,
            mode: movePlan.mode
        };
    }

    private async deleteLegacyDisabledTestsTempDirectory(
        temporaryRootUri: vscode.Uri,
        outputChannel: vscode.OutputChannel
    ): Promise<void> {
        try {
            await vscode.workspace.fs.delete(temporaryRootUri, { recursive: true, useTrash: false });
        } catch (error: any) {
            if (error?.code === 'FileNotFound') {
                return;
            }
            this.outputAdvanced(
                outputChannel,
                this.t('Failed to delete disabled-test isolation temp directory: {0}', error?.message || String(error))
            );
        }
    }

    private async restoreTemporarilyMovedDisabledScenarioFiles(
        temporaryRootUri: vscode.Uri | null,
        movedFiles: LegacyTemporarilyMovedTestFile[],
        outputChannel: vscode.OutputChannel
    ): Promise<number> {
        if (movedFiles.length === 0) {
            if (temporaryRootUri) {
                await this.deleteLegacyDisabledTestsTempDirectory(temporaryRootUri, outputChannel);
            }
            return 0;
        }

        const restoreFailures: string[] = [];
        for (const movedFile of [...movedFiles].reverse()) {
            const temporaryExists = await this.uriExists(movedFile.temporaryUri);
            if (!temporaryExists) {
                continue;
            }

            const sourceExists = await this.uriExists(movedFile.sourceUri);
            if (sourceExists) {
                restoreFailures.push(this.t('{0} (target already exists)', movedFile.sourceUri.fsPath));
                continue;
            }

            try {
                await vscode.workspace.fs.rename(movedFile.temporaryUri, movedFile.sourceUri, { overwrite: false });
            } catch (error: any) {
                restoreFailures.push(this.t('{0} ({1})', movedFile.sourceUri.fsPath, error?.message || String(error)));
            }
        }

        if (restoreFailures.length > 0) {
            const warningMessage = temporaryRootUri
                ? this.t(
                    'Some temporarily moved test files were not restored automatically. Temporary files were kept at {0}. See Output for details.',
                    temporaryRootUri.fsPath
                )
                : this.t('Some temporarily moved test files were not restored automatically. See Output for details.');
            this.outputError(
                outputChannel,
                this.t('Failed to restore {0} temporarily moved test file(s).', String(restoreFailures.length)),
                new Error(restoreFailures.join('\n'))
            );
            kotUi.showWarningMessage(warningMessage);
            return restoreFailures.length;
        }

        if (temporaryRootUri) {
            await this.deleteLegacyDisabledTestsTempDirectory(temporaryRootUri, outputChannel);
        }

        return 0;
    }

    private sendRelationshipStateToWebview(): void {
        if (!this._view?.webview) {
            return;
        }

        const relationshipState = this._relationshipService?.getState() ?? {
            enabled: this.isAffectedMainScenarioHighlightEnabled(),
            currentLabel: null,
            currentScenarioKeys: [],
            relationships: [],
            affectedMainScenarioKeys: [],
            affectedPhaseNames: [],
            currentDefinitionIds: [],
            definitionRelationships: [],
            revision: 0
        };
        this._view.webview.postMessage({
            command: 'updateRelationshipState',
            currentScenarioKeys: relationshipState.currentScenarioKeys,
            relationships: relationshipState.relationships,
            affectedMainScenarioKeys: relationshipState.affectedMainScenarioKeys,
            affectedPhaseNames: relationshipState.affectedPhaseNames,
            currentDefinitionIds: relationshipState.currentDefinitionIds,
            definitionRelationships: relationshipState.definitionRelationships,
            currentLabel: relationshipState.currentLabel,
            enabled: relationshipState.enabled,
            filterRelatedScenarios: this.isRelatedScenarioFilterEnabled()
        });
    }

    public handleActiveEditorChanged(editor: vscode.TextEditor | undefined): void {
        const candidateUri = editor?.document?.uri;
        const shouldHighlight = !!(candidateUri && this.shouldUseUriForAffectedScenarioHighlight(candidateUri));
        const nextUri = shouldHighlight ? candidateUri! : null;

        if (this.areOptionalUrisEqual(this._activeScenarioUriForHighlight, nextUri)) {
            return;
        }

        this._activeScenarioUriForHighlight = nextUri;
        if (this._relationshipService) {
            this._relationshipService.handleActiveEditorChanged(nextUri ?? undefined);
            return;
        }
        this.sendRelationshipStateToWebview();
    }

    private shouldUseUriForAffectedScenarioHighlight(uri: vscode.Uri): boolean {
        return uri.scheme === 'file';
    }

    private shouldTrackUriForCache(uri: vscode.Uri): boolean {
        if (uri.scheme !== 'file') {
            return false;
        }

        const normalizedScanDirPath = this.getScanDirAbsolutePath();
        if (!normalizedScanDirPath) {
            return false;
        }
        const normalizedUriPath = path.resolve(uri.fsPath);

        if (!this.isInCompilerScanRoots(normalizedUriPath)) {
            return false;
        }

        const lowerPath = normalizedUriPath.toLowerCase();
        const baseName = path.basename(lowerPath);
        if (path.extname(baseName) === '.yaml') {
            return true;
        }

        // Folder create/rename/delete events may come without file extension.
        return path.extname(lowerPath) === '';
    }

    private shouldTrackUriForScenarioChange(uri: vscode.Uri): boolean {
        if (uri.scheme !== 'file' || isVanessaRunFeatureCopy(uri.fsPath)) {
            return false;
        }
        const scanDir = this.getScanDirAbsolutePath();
        if (!scanDir) {
            return false;
        }

        const normalizedUriPath = path.resolve(uri.fsPath);
        if (!this.isInCompilerScanRoots(normalizedUriPath)) {
            return false;
        }

        const baseName = path.basename(normalizedUriPath).toLowerCase();
        return path.extname(baseName) === '.yaml'
            || path.extname(baseName) === '.feature'
            || baseName === 'test';
    }

    private async handleScenarioSourceSaved(document: vscode.TextDocument): Promise<void> {
        if (document.uri.scheme !== 'file' || isVanessaRunFeatureCopy(document.uri.fsPath)) { return; }
        const shouldTrackCache = this.shouldTrackUriForCache(document.uri);
        const shouldTrackScenarioChange = this.shouldTrackUriForScenarioChange(document.uri);
        const references = this._definitionReferenceServices;
        const shouldTrackExports = this._scenarioBuildArtifacts.size > 0 && path.extname(document.uri.fsPath).toLowerCase() === '.feature' && !!references;
        if (!shouldTrackCache && !shouldTrackScenarioChange && !shouldTrackExports) { return; }
        // Capture callers before replacing a descriptor that may remove or rename dependencies.
        const related = shouldTrackScenarioChange ? this.getScenarioNamesRelatedToUri(document.uri) : [];
        const affected = related.length ? this.collectScenarioNamesWithCallers(related) : new Set<string>();
        if (shouldTrackCache && !this.upsertScenarioCacheEntryFromDocument(document)) {
            this.invalidateScenarioCatalog();
        }
        if (shouldTrackScenarioChange) {
            for (const name of [...this.getScenarioNamesRelatedToUri(document.uri), ...this.getScenarioNamesByArtifactSourceUri(document.uri)]) {
                affected.add(name);
            }
        }
        if (affected.size) {
            this.markBuiltArtifactsAsStale(affected);
            this.sendRunArtifactsStateToWebview();
        }
        if (shouldTrackExports && references) {
            const callers = await findExportScenarioBuildCallers(document.uri, references);
            const exportedCallers = new Set(callers.flatMap(uri => [
                ...this.getScenarioNamesRelatedToUri(uri), ...this.getScenarioNamesByArtifactSourceUri(uri)
            ]));
            if (exportedCallers.size) {
                this.markBuiltArtifactsAsStale(exportedCallers);
                this.sendRunArtifactsStateToWebview();
            }
        }
    }

    private computeRelativePathForScenarioFile(fileUri: vscode.Uri): string {
        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            return path.dirname(fileUri.fsPath);
        }

        const scanDirPath = this.normalizeFsPathForComparison(resolveScanDirFsPath(workspaceFolders[0].uri));
        const parentDirPath = this.normalizeFsPathForComparison(path.dirname(fileUri.fsPath));

        if (this.isPathInside(scanDirPath, parentDirPath)) {
            return path.relative(scanDirPath, parentDirPath).replace(/\\/g, '/');
        }

        return vscode.workspace.asRelativePath(parentDirPath, false);
    }

    private buildTestInfoFromDocument(document: vscode.TextDocument): TestInfo | null {
        const info = projectedProjectScenario(document);
        return info ? { ...info, hasTestSettings: info.hasTestSettings ?? this.getScenarioCatalog()?.byUri.get(document.uri.toString())?.hasTestSettings,
            relativePath: this.computeRelativePathForScenarioFile(document.uri) } : null;
    }

    public upsertScenarioCacheEntryFromDocument(document: vscode.TextDocument): boolean {
        if (!this.shouldTrackUriForCache(document.uri)) {
            return false;
        }

        try {
            const catalog = this.getScenarioCatalog();
            if (!catalog) {
                return false;
            }

            const updatedInfo = this.buildTestInfoFromDocument(document);
            const uriKey = document.uri.toString();
            const existing = catalog.byUri.get(uriKey);
            if ((!existing && !updatedInfo)
                || (existing && updatedInfo && areScenarioCatalogEntriesEqual(existing, updatedInfo))) {
                return true;
            }

            return this._scenarioCatalogState.update(current => updatedInfo
                ? upsertScenarioInCatalog(current, updatedInfo)
                : removeScenarioFromCatalogByUri(current, uriKey));
        } catch (error) {
            console.error('[PhaseSwitcherProvider] Failed to incrementally update scenario cache entry:', error);
            return false;
        }
    }

    private async upsertScenarioCacheEntriesFromUris(uris: readonly vscode.Uri[]): Promise<boolean> {
        const catalog = this.getScenarioCatalog();
        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!catalog || !workspaceRootUri) {
            return false;
        }

        const scenarioUris = uris.filter(uri =>
            path.extname(uri.fsPath).toLowerCase() === '.yaml' && this.shouldTrackUriForCache(uri)
        );
        if (scenarioUris.length !== uris.filter(uri => this.shouldTrackUriForCache(uri)).length) {
            return false;
        }

        const scanRootUri = vscode.Uri.file(resolveScanDirFsPath(workspaceRootUri));
        let nextCatalog = catalog;
        for (const uri of scenarioUris) {
            const scenarioInfo = await readScenarioInfo(uri, scanRootUri);
            if (!scenarioInfo) {
                return false;
            }
            nextCatalog = upsertScenarioInCatalog(nextCatalog, { ...scenarioInfo,
                hasTestSettings: scenarioInfo.hasTestSettings ?? catalog.byUri.get(uri.toString())?.hasTestSettings });
        }

        if (nextCatalog === catalog) {
            return true;
        }
        return this._scenarioCatalogState.update(() => nextCatalog);
    }

    private removeScenarioCacheEntriesForUris(uris: readonly vscode.Uri[]): boolean {
        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return false;
        }

        let nextCatalog = catalog;
        for (const uri of uris.filter(candidate => this.shouldTrackUriForCache(candidate))) {
            const normalizedPath = path.resolve(uri.fsPath);
            if (path.extname(normalizedPath).toLowerCase() === '.yaml') {
                nextCatalog = removeScenarioFromCatalogByUri(nextCatalog, uri.toString());
                continue;
            }

            for (const scenario of nextCatalog.all) {
                if (this.isPathInside(normalizedPath, path.resolve(scenario.yamlFileUri.fsPath))) {
                    nextCatalog = removeScenarioFromCatalogByUri(nextCatalog, scenario.yamlFileUri.toString());
                }
            }
        }

        return this._scenarioCatalogState.update(() => nextCatalog);
    }

    private async updateScenarioCacheEntriesForRenames(
        files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]
    ): Promise<boolean> {
        const catalog = this.getScenarioCatalog();
        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!catalog || !workspaceRootUri) {
            return false;
        }

        const affectedFiles = files.filter(({ oldUri, newUri }) =>
            this.shouldTrackUriForCache(oldUri) || this.shouldTrackUriForCache(newUri)
        );
        if (affectedFiles.some(({ oldUri, newUri }) =>
            path.extname(oldUri.fsPath).toLowerCase() !== '.yaml'
            || path.extname(newUri.fsPath).toLowerCase() !== '.yaml'
        )) {
            return false;
        }

        const scanRootUri = vscode.Uri.file(resolveScanDirFsPath(workspaceRootUri));
        let nextCatalog = catalog;
        for (const { oldUri, newUri } of affectedFiles) {
            nextCatalog = removeScenarioFromCatalogByUri(nextCatalog, oldUri.toString());
            if (this.shouldTrackUriForCache(newUri)) {
                const scenarioInfo = await readScenarioInfo(newUri, scanRootUri);
                if (!scenarioInfo) {
                    return false;
                }
                nextCatalog = upsertScenarioInCatalog(nextCatalog, { ...scenarioInfo,
                    hasTestSettings: scenarioInfo.hasTestSettings ?? catalog.byUri.get(oldUri.toString())?.hasTestSettings });
            }
        }

        return this._scenarioCatalogState.update(() => nextCatalog);
    }

    private buildScenarioRuntimeRenameCandidates(
        files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[],
        scenarioKeys: Iterable<ScenarioRuntimeKey>
    ): Array<{ oldKey: ScenarioRuntimeKey; newKey: ScenarioRuntimeKey }> {
        const candidates = new Map<ScenarioRuntimeKey, ScenarioRuntimeKey>();
        for (const oldKey of scenarioKeys) {
            let oldScenarioUri: vscode.Uri;
            try {
                oldScenarioUri = vscode.Uri.parse(oldKey);
            } catch {
                continue;
            }
            let nextScenarioUri = oldScenarioUri;
            for (const { oldUri, newUri } of files) {
                nextScenarioUri = this.remapUriAfterRename(nextScenarioUri, oldUri, newUri)
                    ?? nextScenarioUri;
            }
            const newKey = nextScenarioUri.toString();
            if (newKey !== oldKey) {
                candidates.set(oldKey, newKey);
            }
        }
        return [...candidates].map(([oldKey, newKey]) => ({ oldKey, newKey }));
    }

    private async handleScenarioFilesRenamed(
        files: readonly { oldUri: vscode.Uri; newUri: vscode.Uri }[]
    ): Promise<void> {
        const previousCatalog = this.getScenarioCatalog();
        if (previousCatalog) {
            const env = projectLibraryEnvironment();
            try {
                for (const info of previousCatalog.all) {
                    let target = info.yamlFileUri;
                    for (const file of files) { target = this.remapUriAfterRename(target, file.oldUri, file.newUri) ?? target; }
                    if (!this.areUrisEqual(target, info.yamlFileUri) && this.shouldTrackUriForCache(target)) {
                        await remapProjectScenarioMetadata(info, { ...info, yamlFileUri: target }, env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved);
                    }
                }
            } catch (error) {
                kotUi.showErrorMessage(this.t('Could not move project metadata: {0}', error instanceof Error ? error.message : String(error)));
                this.invalidateScenarioCatalog();
                return;
            }
        }
        const selectionStates = this.captureMainScenarioSelectionStatesForRename(previousCatalog);
        const customInfobasePaths = this.captureScenarioCustomInfobasePathsForRename(previousCatalog);
        const affectsCatalog = files.some(({ oldUri, newUri }) =>
            this.shouldTrackUriForCache(oldUri) || this.shouldTrackUriForCache(newUri)
        );
        let refreshedCatalog = previousCatalog;
        if (affectsCatalog) {
            try {
                const updated = await this.updateScenarioCacheEntriesForRenames(files);
                if (!updated) {
                    this.invalidateScenarioCatalog();
                    refreshedCatalog = await this.ensureFreshScenarioCatalog();
                } else {
                    refreshedCatalog = this.getScenarioCatalog();
                }
            } catch (error) {
                console.error('[PhaseSwitcherProvider] Failed to rename scenario catalog entries:', error);
                this.invalidateScenarioCatalog();
                return;
            }
        }
        if (!refreshedCatalog) {
            return;
        }

        const candidateKeys = new Set<ScenarioRuntimeKey>([
            ...(previousCatalog?.all.map(getScenarioRuntimeKey) ?? []),
            ...Object.keys(selectionStates ?? {}),
            ...Object.keys(customInfobasePaths ?? {}),
            ...this.getKnownScenarioRuntimeKeys()
        ]);
        const renamePlan = resolveConfirmedScenarioRuntimeRenames(
            this.buildScenarioRuntimeRenameCandidates(files, candidateKeys),
            refreshedCatalog
        );
        try {
            await this.applyMainScenarioSelectionRenamePlan(selectionStates, renamePlan);
        } catch (error) {
            console.error('[PhaseSwitcherProvider] Failed to remap scenario selection state:', error);
        }
        try {
            await this.applyScenarioCustomInfobaseRenamePlan(customInfobasePaths, renamePlan);
        } catch (error) {
            console.error('[PhaseSwitcherProvider] Failed to remap scenario infobase state:', error);
        }

        this.applyScenarioRuntimeRenamePlan(renamePlan, refreshedCatalog);

        if (!this._activeScenarioUriForHighlight) {
            return;
        }
        let remappedUri: vscode.Uri | null = this._activeScenarioUriForHighlight;
        let changed = false;
        for (const { oldUri, newUri } of files) {
            if (!remappedUri) {
                break;
            }
            const nextUri = this.remapUriAfterRename(remappedUri, oldUri, newUri);
            if (!nextUri || this.areUrisEqual(remappedUri, nextUri)) {
                continue;
            }
            remappedUri = nextUri;
            changed = true;
        }
        if (changed) {
            this._activeScenarioUriForHighlight = remappedUri && this.shouldUseUriForAffectedScenarioHighlight(remappedUri)
                ? remappedUri
                : null;
            this._relationshipService?.handleActiveEditorChanged(
                this._activeScenarioUriForHighlight ?? undefined
            );
            this.sendRelationshipStateToWebview();
        }
    }

    private publishScenarioCatalog(catalog: ScenarioCatalog): void {
        this._scenarioCatalogState.replace(catalog);
    }

    private invalidateScenarioCatalog(clearPublishedCache: boolean = false): void {
        this._scenarioCatalogState.invalidate();
        if (clearPublishedCache) {
            this._onDidUpdateScenarioCatalog.fire(null);
        }
    }

    private async loadScenarioCatalog(): Promise<ScenarioCatalog> {
        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!workspaceRootUri) {
            return buildScenarioCatalog([]);
        }
        return scanWorkspaceForScenarioCatalog(workspaceRootUri);
    }

    private async refreshTestCacheFromDisk(reason: string): Promise<void> {
        console.log(`[PhaseSwitcherProvider] Refreshing test cache from disk. Reason: ${reason}`);
        this.invalidateScenarioCatalog();
        const catalog = await this.ensureFreshScenarioCatalog();
        console.log(`[PhaseSwitcherProvider] Cache refreshed. Total definitions: ${catalog.all.length}`);
    }

    public async initializeTestCache(): Promise<void> {
        await this.ensureFreshScenarioCatalog();
    }


    constructor(extensionUri: vscode.Uri, context: vscode.ExtensionContext) {
        this._extensionUri = extensionUri;
        this._context = context;
        context.subscriptions.push(this._onDidChangeFavoriteScenarios);
        context.subscriptions.push(this._onDidChangeScenarioArtifacts, this._onDidChangeBuildState);
        console.log("[PhaseSwitcherProvider] Initialized.");
        this._featureExecutionHighlighter = new VanessaExecutionHighlighter();
        context.subscriptions.push(this._featureExecutionHighlighter);


        context.subscriptions.push(workspaceSettings.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('kotTestToolkit.assembleScript.showDriveFeatures')
                || e.affectsConfiguration('kotTestToolkit.paths.firstLaunchFolder')) {
                void this.refreshFirstLaunchArchiveAvailabilityContext();
            }
            if (e.affectsConfiguration('kotTestToolkit.runtime.directory')) {
                this._startupArtifactsRestoreAttempted = false;
                this.disposeScenarioArtifactBuildRootWatcher();
                this._scenarioBuildArtifacts.clear();
                this._staleBuiltScenarioNames.clear();
                this._scenarioExecutionStates.clear();
                this._scenarioLastLaunchContexts.clear();
                this.stopAllFeatureStepTrackers();
                this.stopAllTrackedRunLogWatchers();
                this.disposeAllLiveRunLogWatchers();
            }
            if (e.affectsConfiguration('kotTestToolkit.runVanessa.liveLogRefreshSeconds')) {
                this.rearmLiveFeatureStepTrackerTimers();
                this.rearmLiveRunLogWatcherTimers();
                this.rearmTrackedRunWatcherTimers();
                this.rearmVanessaRuntimeLogMonitorTimer();
            }
            if (e.affectsConfiguration('kotTestToolkit.runVanessa.autoDetectMinStartupUpdates')
                || e.affectsConfiguration('kotTestToolkit.runVanessa.autoDetectInactivityTimeoutSeconds')) {
                this.resetVanessaRuntimeLogMonitorState({ clearAutoDetectedRuns: true });
            }
            if (e.affectsConfiguration('kotTestToolkit.runVanessa.runtimeDirectory')) {
                this.resetVanessaRuntimeLogMonitorState({ clearAutoDetectedRuns: true });
            }
            // Configuration changes will trigger panel refresh when needed
                if (this._view && this._view.visible) {
                console.log("[PhaseSwitcherProvider] Configuration changed, refreshing panel...");
                    this._sendInitialState(this._view.webview);
            }
        }));

        context.subscriptions.push(this.onDidUpdateScenarioCatalog(() => {
            this.sendRelationshipStateToWebview();
        }));

        context.subscriptions.push(vscode.window.onDidChangeVisibleTextEditors(() => {
            this.applyRunningFeatureStepDecorations();
        }));
        context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => this.updateRunningStepAction()));

        context.subscriptions.push(vscode.window.onDidChangeTextEditorVisibleRanges(event => {
            this.handleRunningStepVisibleRangesChanged(event);
        }));

        context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
            if (!event.contentChanges.length) {
                return;
            }
            const document = event.document;
            if (document.uri.scheme !== 'file') {
                return;
            }
            if (path.extname(document.uri.fsPath).toLowerCase() !== '.feature') {
                return;
            }
            this.clearFeatureStepHighlightsByFeaturePath(document.uri.fsPath);
        }));

        context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(document => {
            void this.handleScenarioSourceSaved(document).catch(error => {
                console.error('[PhaseSwitcherProvider] Failed to update source build state:', error);
            });
        }));

        context.subscriptions.push(vscode.workspace.onDidCreateFiles(event => {
            if (!event.files.some(uri => this.shouldTrackUriForCache(uri))) {
                return;
            }
            void this.upsertScenarioCacheEntriesFromUris(event.files).then(updated => {
                if (!updated) {
                    this.invalidateScenarioCatalog();
                }
            }).catch(error => {
                console.error('[PhaseSwitcherProvider] Failed to add scenario cache entries:', error);
                this.invalidateScenarioCatalog();
            });
        }));

        context.subscriptions.push(vscode.workspace.onDidDeleteFiles(event => {
            this.removeScenarioCustomInfobasePathsForUris(event.files);
            void this.removeMainScenarioSelectionStatesForUris(event.files).catch(error => {
                console.error('[PhaseSwitcherProvider] Failed to remove scenario selection state:', error);
            });
            if (event.files.some(uri => this.shouldTrackUriForCache(uri))) {
                const updated = this.removeScenarioCacheEntriesForUris(event.files);
                if (!updated) {
                    this.invalidateScenarioCatalog();
                }
            }

            if (event.files.length > 0) {
                let changed = false;
                for (const scenarioKey of this.getKnownScenarioRuntimeKeys()) {
                    let scenarioUri: vscode.Uri;
                    try {
                        scenarioUri = vscode.Uri.parse(scenarioKey);
                    } catch {
                        continue;
                    }
                    const wasDeleted = event.files.some(uri => this.areUrisEqual(uri, scenarioUri)
                        || (uri.scheme === 'file'
                            && scenarioUri.scheme === 'file'
                            && this.isPathInside(uri.fsPath, scenarioUri.fsPath)));
                    if (wasDeleted) {
                        changed = this.disposeScenarioRuntimeKey(scenarioKey) || changed;
                    }
                }
                if (changed) {
                    this.sendRunArtifactsStateToWebview();
                }
            }
        }));

        context.subscriptions.push(vscode.workspace.onDidRenameFiles(event => {
            void this.handleScenarioFilesRenamed(event.files);
        }));

        context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => {
            void this.refreshFirstLaunchArchiveAvailabilityContext();
            this.invalidateScenarioCatalog(true);
            this._startupArtifactsRestoreAttempted = false;
            this.disposeScenarioArtifactBuildRootWatcher();
            this._scenarioBuildArtifacts.clear();
            this._staleBuiltScenarioNames.clear();
            this._scenarioExecutionStates.clear();
            this._scenarioLastLaunchContexts.clear();
            this.stopAllFeatureStepTrackers();
            this.stopAllTrackedRunLogWatchers();
            this.disposeAllLiveRunLogWatchers();
            this.resetVanessaRuntimeLogMonitorState({ clearAutoDetectedRuns: true });
            this.sendRunArtifactsStateToWebview();
            this.handleActiveEditorChanged(vscode.window.activeTextEditor);
            if (this._view?.visible) {
                void this._sendInitialState(this._view.webview);
            }
        }));


        context.subscriptions.push({
            dispose: () => {
                void this.disposeVanessaDebugRuntimeFiles();
                this._vanessaRuntimeLogMonitorEnabled = false;
                this.stopVanessaRuntimeLogMonitor();
                this.stopAllFeatureStepTrackers();
                this.stopAllTrackedRunLogWatchers();
                this.disposeAllLiveRunLogWatchers();
                this.disposeScenarioArtifactBuildRootWatcher();
                if (this._scenarioArtifactRefreshTimer) {
                    clearTimeout(this._scenarioArtifactRefreshTimer);
                    this._scenarioArtifactRefreshTimer = null;
                }
                this._buildOutputChannel?.dispose();
                this._buildOutputChannel = undefined;
                this._runOutputChannel?.dispose();
                this._runOutputChannel = undefined;
            }
        });
        void this.refreshFirstLaunchArchiveAvailabilityContext();
    }

    private async loadLocalizationBundleIfNeeded(): Promise<void> {
        const cfg = workspaceSettings.getConfiguration('kotTestToolkit.localization');
        const override = (cfg.get<string>('languageOverride') as 'System' | 'English' | 'Русский') || 'System';
        this._langOverride = override;
        if (override === 'Русский') {
            try {
                const ruUri = vscode.Uri.joinPath(this._extensionUri, 'l10n', 'bundle.l10n.ru.json');
                const bytes = await vscode.workspace.fs.readFile(ruUri);
                this._ruBundle = JSON.parse(Buffer.from(bytes).toString('utf-8')) as Record<string, string>;
            } catch (e) {
                console.warn('[PhaseSwitcherProvider] Failed to load RU bundle:', e);
                this._ruBundle = null;
            }
                } else {
            this._ruBundle = null;
        }
    }

    private formatPlaceholders(template: string, args: string[]): string {
        return template.replace(/\{(\d+)\}/g, (m, idx) => {
            const i = Number(idx);
            return i >= 0 && i < args.length ? args[i] : m;
        });
    }

    private t(message: string, ...args: string[]): string {
        if (this._langOverride === 'System') {
            return vscode.l10n.t(message, ...args);
        }
        if (this._langOverride === 'Русский') {
            const translated = (this._ruBundle && this._ruBundle[message]) || message;
            return args.length ? this.formatPlaceholders(translated, args) : translated;
        }
        // en override: return default English and format placeholders
        return args.length ? this.formatPlaceholders(message, args) : message;
    }

    private getBuildOutputChannel(): vscode.OutputChannel {
        if (!this._buildOutputChannel) {
            this._buildOutputChannel = vscode.window.createOutputChannel("KOT Test Assembly");
        }
        return this._buildOutputChannel;
    }

    private getRunOutputChannel(): vscode.OutputChannel {
        if (!this._runOutputChannel) {
            this._runOutputChannel = vscode.window.createOutputChannel("KOT Test Run");
        }
        return this._runOutputChannel;
    }

    private getOutputChannel(): vscode.OutputChannel {
        return this.getBuildOutputChannel();
    }

    private isAdvancedOutputLoggingEnabled(): boolean {
        return workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<boolean>('output.advancedLogging', false);
    }

    private shouldShowVanessaOutputPanel(): boolean {
        return workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<boolean>('runVanessa.showOutputPanel', false);
    }

    private getOutputTimestamp(): string {
        return new Date().toLocaleTimeString(undefined, { hour12: false });
    }

    private outputInfo(outputChannel: vscode.OutputChannel, message: string): void {
        outputChannel.appendLine(`[${this.getOutputTimestamp()}] ${message}`);
    }

    private outputAdvanced(outputChannel: vscode.OutputChannel, message: string): void {
        if (!this.isAdvancedOutputLoggingEnabled()) {
            return;
        }
        outputChannel.appendLine(`[${this.getOutputTimestamp()}] [advanced] ${message}`);
    }

    private outputError(
        outputChannel: vscode.OutputChannel,
        message: string,
        error?: unknown
    ): void {
        outputChannel.appendLine(`[${this.getOutputTimestamp()}] ${message}`);
        if (error && this.isAdvancedOutputLoggingEnabled()) {
            const details = error instanceof Error
                ? (error.stack || error.message)
                : String(error);
            if (details.trim()) {
                outputChannel.appendLine(details.trim());
            }
        }
    }

    private appendProcessOutputTail(
        outputChannel: vscode.OutputChannel,
        processName: string,
        stdoutData: string,
        stderrData: string
    ): void {
        if (!this.isAdvancedOutputLoggingEnabled()) {
            return;
        }

        const combined = [stderrData, stdoutData]
            .filter(chunk => chunk && chunk.trim().length > 0)
            .join('\n')
            .trim();
        if (!combined) {
            return;
        }

        const lines = combined.split(/\r\n|\r|\n/).filter(Boolean);
        const tail = lines.slice(Math.max(0, lines.length - 40)).join('\n');
        if (!tail.trim()) {
            return;
        }

        this.outputAdvanced(outputChannel, this.t('Process output tail for {0}:', processName));
        outputChannel.appendLine(tail);
    }

    private appendScenarioRunLogReference(
        outputChannel: vscode.OutputChannel,
        scenarioName: string,
        runLogPath?: string
    ): void {
        const normalizedPath = runLogPath?.trim();
        if (!normalizedPath) {
            return;
        }
        const absoluteLogPath = path.resolve(normalizedPath);
        this.outputInfo(outputChannel, this.t('Run log for "{0}": {1}', scenarioName, absoluteLogPath));
    }

    private getLiveRunLogRefreshIntervalMs(): number {
        const seconds = workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<number>('runVanessa.liveLogRefreshSeconds', 2);
        const safeSeconds = Number.isFinite(seconds) ? Math.max(1, Math.min(60, Math.round(seconds))) : 2;
        return safeSeconds * 1000;
    }

    private getVanessaAutoDetectMinStartupUpdates(): number {
        const value = workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<number>('runVanessa.autoDetectMinStartupUpdates', 2);
        return Number.isFinite(value) ? Math.max(1, Math.min(10, Math.round(value))) : 2;
    }

    private getVanessaAutoDetectInactivityTimeoutMs(): number {
        const seconds = workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<number>('runVanessa.autoDetectInactivityTimeoutSeconds', 20);
        const safeSeconds = Number.isFinite(seconds) ? Math.max(5, Math.min(3600, Math.round(seconds))) : 20;
        return safeSeconds * 1000;
    }

    private rearmLiveFeatureStepTrackerTimers(): void {
        const intervalMs = this.getLiveRunLogRefreshIntervalMs();
        for (const tracker of this._liveFeatureStepTrackers.values()) {
            clearInterval(tracker.timer);
            tracker.timer = setInterval(() => void this.pollFeatureStepTracker(tracker.scenarioKey), intervalMs);
        }
    }

    private rearmLiveRunLogWatcherTimers(): void {
        const intervalMs = this.getLiveRunLogRefreshIntervalMs();
        for (const watcher of this._liveRunLogWatchers.values()) {
            clearInterval(watcher.timer);
            watcher.timer = setInterval(() => void this.pollLiveRunLogWatcher(watcher.scenarioKey), intervalMs);
        }
    }

    private rearmTrackedRunWatcherTimers(): void {
        const intervalMs = this.getLiveRunLogRefreshIntervalMs();
        for (const runsMap of this._externalTrackedRunsByScenario.values()) {
            for (const [runLogKey, tracker] of runsMap.entries()) {
                if (!tracker.timer) {
                    continue;
                }
                clearInterval(tracker.timer);
                tracker.timer = setInterval(
                    () => void this.pollTrackedRunLogWatcher(tracker.scenarioKey, runLogKey),
                    intervalMs
                );
            }
        }
    }

    private startVanessaRuntimeLogMonitor(): void {
        if (!this._vanessaRuntimeLogMonitorEnabled) {
            return;
        }
        if (this._vanessaRuntimeLogMonitorTimer) {
            return;
        }

        this._vanessaRuntimeLogMonitorStartedAt = Date.now();
        this._vanessaRuntimeLogMonitorTimer = setInterval(
            () => {
                void this.pollVanessaRuntimeLogMonitor();
            },
            this.getLiveRunLogRefreshIntervalMs()
        );
        void this.pollVanessaRuntimeLogMonitor();
    }

    private stopVanessaRuntimeLogMonitor(): void {
        if (this._vanessaRuntimeLogMonitorTimer) {
            clearInterval(this._vanessaRuntimeLogMonitorTimer);
            this._vanessaRuntimeLogMonitorTimer = null;
        }
        this._isVanessaRuntimeLogMonitorPolling = false;
    }

    private rearmVanessaRuntimeLogMonitorTimer(): void {
        if (!this._vanessaRuntimeLogMonitorTimer) {
            this.startVanessaRuntimeLogMonitor();
            return;
        }

        clearInterval(this._vanessaRuntimeLogMonitorTimer);
        this._vanessaRuntimeLogMonitorTimer = setInterval(
            () => {
                void this.pollVanessaRuntimeLogMonitor();
            },
            this.getLiveRunLogRefreshIntervalMs()
        );
    }

    private resetVanessaRuntimeLogMonitorState(
        options?: {
            clearAutoDetectedRuns?: boolean;
        }
    ): void {
        this._vanessaRuntimeLogMonitorStartedAt = Date.now();
        this._vanessaRuntimeLogSnapshots.clear();
        if (options?.clearAutoDetectedRuns) {
            this.clearAutoDetectedTrackedRuns();
        }
        this.startVanessaRuntimeLogMonitor();
    }

    private clearAutoDetectedTrackedRuns(): void {
        let changed = false;

        for (const [scenarioKey, trackedRuns] of this._externalTrackedRunsByScenario.entries()) {
            const runKeysToRemove = Array.from(trackedRuns.entries())
                .filter(([, tracker]) => tracker.origin === 'autoDetected')
                .map(([runKey]) => runKey);
            if (runKeysToRemove.length === 0) {
                continue;
            }

            for (const runKey of runKeysToRemove) {
                const tracker = trackedRuns.get(runKey);
                if (tracker) {
                    this.stopTrackedRunTimer(tracker);
                }
                trackedRuns.delete(runKey);
                changed = true;
            }

            const activeRunKey = this._activeTrackedRunKeyByScenario.get(scenarioKey);
            if (activeRunKey && !trackedRuns.has(activeRunKey)) {
                this._activeTrackedRunKeyByScenario.delete(scenarioKey);
            }
            if (trackedRuns.size === 0) {
                this._externalTrackedRunsByScenario.delete(scenarioKey);
            }
        }

        if (changed) {
            this.sendRunArtifactsStateToWebview();
        }
    }

    private findTrackedRunByRunLogKey(
        runLogKey: string
    ): {
        scenarioKey: ScenarioRuntimeKey;
        tracker: ExternalTrackedRunState;
    } | null {
        for (const [scenarioKey, trackedRuns] of this._externalTrackedRunsByScenario.entries()) {
            const tracker = trackedRuns.get(runLogKey);
            if (tracker) {
                return {
                    scenarioKey,
                    tracker
                };
            }
        }

        return null;
    }

    private removeAutoDetectedTrackedRunByKey(
        runLogKey: string,
        reason: 'replaced' | 'missing'
    ): boolean {
        const located = this.findTrackedRunByRunLogKey(runLogKey);
        if (!located || located.tracker.origin !== 'autoDetected') {
            return false;
        }

        const { scenarioKey, tracker } = located;
        const trackedRuns = this.getTrackedRunsMapForScenario(scenarioKey);
        if (!trackedRuns || !trackedRuns.has(runLogKey)) {
            return false;
        }

        const wasActive = this._activeTrackedRunKeyByScenario.get(scenarioKey) === runLogKey;
        this.stopTrackedRunTimer(tracker);
        trackedRuns.delete(runLogKey);

        if (trackedRuns.size === 0) {
            this._externalTrackedRunsByScenario.delete(scenarioKey);
        }

        if (wasActive) {
            this.setActiveTrackedRunForScenario(scenarioKey, undefined, {
                refreshHighlights: true,
                notifyWebview: false
            });
        } else {
            this.refreshScenarioHighlightsBySelectedRunSource(scenarioKey);
        }

        if (reason === 'missing') {
            this.outputAdvanced(this.getRunOutputChannel(),
                this.t('Auto-detected Vanessa run tracking stopped for "{0}" because the run log disappeared.', tracker.scenarioName));
            this.sendRunArtifactsStateToWebview();
        }
        return true;
    }

    private buildScenarioNameLookupMaps(): {
        exactNamesByLowercase: Map<string, string>;
        normalizedNames: Map<string, string[]>;
    } {
        const exactNamesByLowercase = new Map<string, string>();
        const normalizedNames = new Map<string, string[]>();

        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return {
                exactNamesByLowercase,
                normalizedNames
            };
        }

        const eligibleNames = [...catalog.byName.entries()]
            .filter(([, definitions]) => definitions.length === 1 && this.isMainScenario(definitions[0]))
            .map(([scenarioName]) => scenarioName);
        for (const [lower, scenarioName] of buildUniqueCaseInsensitiveNameLookup(eligibleNames)) {
            exactNamesByLowercase.set(lower, scenarioName);
        }

        for (const scenarioName of eligibleNames) {
            const normalized = this.normalizeScenarioLookupKey(scenarioName);
            if (!normalized) {
                continue;
            }
            const bucket = normalizedNames.get(normalized) || [];
            bucket.push(scenarioName);
            normalizedNames.set(normalized, bucket);
        }

        return {
            exactNamesByLowercase,
            normalizedNames
        };
    }

    private resolveScenarioForAutoDetectedVanessaLog(
        runLogPath: string, content: string
    ): {
        scenarioKey: ScenarioRuntimeKey;
        scenarioName: string;
        initialFeaturePath?: string;
        expectedScenarioName?: string;
    } | null {
        const parsed = this.parseTrackingSessionFromLogFile(runLogPath, content);
        if (parsed?.featurePathFromLog && isVanessaRunFeatureCopy(parsed.featurePathFromLog) ||
            parsed?.session.featurePath && isVanessaRunFeatureCopy(parsed.session.featurePath)) { return null; }
        const standalone = parsed && this._standaloneFeatureArtifacts?.get(parsed.session.sessionKey);
        if (standalone) {
            return {
                scenarioKey: standalone.scenarioKey,
                scenarioName: standalone.scenarioName,
                initialFeaturePath: parsed.session.featurePath || standalone.featurePath
            };
        }
        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return null;
        }
        if (parsed?.session.expectedScenarioName) {
            const scenarioKey = resolveUniqueRuntimeKeyByName(catalog, parsed.session.expectedScenarioName);
            const scenarioInfo = scenarioKey ? catalog.byUri.get(scenarioKey) : undefined;
            if (this.isMainScenario(scenarioInfo)) {
                return {
                    scenarioKey: scenarioKey!,
                    scenarioName: parsed.session.expectedScenarioName,
                    initialFeaturePath: parsed.session.featurePath,
                    expectedScenarioName: parsed.session.expectedScenarioName
                };
            }
        }

        const { exactNamesByLowercase, normalizedNames } = this.buildScenarioNameLookupMaps();
        const candidateNames = new Set<string>();
        const parsedScenarioName = parsed?.scenarioFromLog?.trim();
        if (parsedScenarioName) {
            candidateNames.add(parsedScenarioName);
        }
        const featurePathFromLog = parsed?.featurePathFromLog?.trim();
        if (featurePathFromLog) {
            candidateNames.add(path.basename(featurePathFromLog, path.extname(featurePathFromLog)));
        }
        candidateNames.add(path.basename(runLogPath, path.extname(runLogPath)));

        for (const candidate of candidateNames) {
            const resolvedScenarioName = this.tryResolveScenarioByName(candidate, exactNamesByLowercase, normalizedNames);
            if (!resolvedScenarioName) {
                continue;
            }

            const scenarioKey = resolveUniqueRuntimeKeyByName(catalog, resolvedScenarioName);
            const scenarioInfo = scenarioKey ? catalog.byUri.get(scenarioKey) : undefined;
            if (!this.isMainScenario(scenarioInfo)) {
                continue;
            }

            return {
                scenarioKey: scenarioKey!,
                scenarioName: resolvedScenarioName,
                initialFeaturePath: featurePathFromLog || this.getScenarioBuildArtifact(resolvedScenarioName, scenarioKey!)?.featurePath,
                expectedScenarioName: resolvedScenarioName
            };
        }

        return null;
    }

    private shouldAutoActivateTrackedRun(scenarioKey: ScenarioRuntimeKey, runLogKey: string): boolean {
        const internalState = this._scenarioExecutionStates.get(scenarioKey);
        if (internalState?.status === 'running') {
            return false;
        }

        const activeTrackedRun = this.getActiveTrackedRunForScenario(scenarioKey);
        if (!activeTrackedRun) {
            return true;
        }
        if (activeTrackedRun.runLogKey === runLogKey) {
            return true;
        }
        return activeTrackedRun.origin === 'autoDetected';
    }

    private isInternalRunningStateUsingRunLog(runLogKey: string): boolean {
        for (const scenarioKey of this._mcpFeatureRuns ?? []) {
            const runLogPath = this._liveFeatureStepTrackers.get(scenarioKey)?.runLogPath;
            if (runLogPath && this.getRunLogTrackingKey(runLogPath) === runLogKey) {
                return true;
            }
        }
        for (const executionState of this._scenarioExecutionStates.values()) {
            if (executionState.status !== 'running') {
                continue;
            }

            const runLogPath = executionState.runLogPath?.trim();
            if (!runLogPath) {
                continue;
            }

            if (this.getRunLogTrackingKey(runLogPath) === runLogKey) {
                return true;
            }
        }
        return false;
    }

    private async pollVanessaRuntimeLogMonitor(): Promise<void> {
        if (this._isVanessaRuntimeLogMonitorPolling) {
            return;
        }
        this._isVanessaRuntimeLogMonitorPolling = true;

        try {
            const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
            if (!workspaceRootPath) {
                return;
            }

            const now = Date.now();
            const minStartupUpdates = this.getVanessaAutoDetectMinStartupUpdates();
            const inactivityTimeoutMs = this.getVanessaAutoDetectInactivityTimeoutMs();

            const runtimeDirectory = this.resolveVanessaRuntimeDirectory(workspaceRootPath);
            if (!fs.existsSync(runtimeDirectory)) {
                return;
            }

            let directoryEntries: fs.Dirent[] = [];
            try {
                directoryEntries = await fs.promises.readdir(runtimeDirectory, { withFileTypes: true });
            } catch {
                return;
            }

            const linkedPath = this._externalVanessa?.logPath();
            const linkedKey = linkedPath && this.getRunLogTrackingKey(linkedPath);
            const logPaths = new Map<string, string>();
            for (const entry of directoryEntries) {
                if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.log') {
                    const file = path.join(runtimeDirectory, entry.name);
                    logPaths.set(this.getRunLogTrackingKey(file), file);
                }
            }
            // Managed MCP logs live in logs/. Only follow the explicitly linked external run.
            for (const [key, snapshot] of this._vanessaRuntimeLogSnapshots) {
                if (!logPaths.has(key) && this.findTrackedRunByRunLogKey(key)?.tracker.origin === 'autoDetected') {
                    logPaths.set(key, snapshot.runLogPath);
                }
            }
            if (linkedPath && linkedKey && this._externalVanessa?.session.snapshot.execution?.external) {
                logPaths.set(linkedKey, linkedPath);
            }
            for (const [runLogKey, runLogPath] of logPaths) {
                let stat: fs.Stats;
                try {
                    stat = await fs.promises.stat(runLogPath);
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code === 'ENOENT') { logPaths.delete(runLogKey); }
                    continue;
                }
                if (!stat.isFile()) { continue; }

                const identity = fileIdentity(stat);
                const previous = this._vanessaRuntimeLogSnapshots.get(runLogKey);
                const snapshot: VanessaRuntimeLogSnapshot = previous ?? {
                    runLogPath, identity, lastMtimeMs: stat.mtimeMs, lastSize: stat.size,
                    startupFreshUpdateCount: 0, lastFreshActivityAt: 0
                };
                const fresh = previous ? stat.mtimeMs !== snapshot.lastMtimeMs || stat.size !== snapshot.lastSize
                    || identity !== snapshot.identity : stat.mtimeMs >= this._vanessaRuntimeLogMonitorStartedAt;
                const inactive = snapshot.lastFreshActivityAt > 0 && now - snapshot.lastFreshActivityAt >= inactivityTimeoutMs;
                if (inactive) { snapshot.startupFreshUpdateCount = 0; }
                if (fresh) { snapshot.lastFreshActivityAt = now; }
                Object.assign(snapshot, { identity, lastMtimeMs: stat.mtimeMs, lastSize: stat.size });
                this._vanessaRuntimeLogSnapshots.set(runLogKey, snapshot);

                const tracker = this.findTrackedRunByRunLogKey(runLogKey)?.tracker;
                if (tracker?.origin === 'manual' || this.isInternalRunningStateUsingRunLog(runLogKey)) {
                    snapshot.startupFreshUpdateCount = 0;
                    continue;
                }
                const session = runLogKey === linkedKey ? this._externalVanessa?.session.snapshot : undefined;
                const external = session?.execution?.external && session.execution.runId && session.status === 'running'
                    && session.execution.status === 'running' ? session.execution : undefined;
                if (fresh && !tracker) { snapshot.startupFreshUpdateCount++; }
                if (fresh || snapshot.retryRead) {
                    if (!tracker && !external && snapshot.startupFreshUpdateCount < minStartupUpdates) { continue; }
                    snapshot.retryRead = true;
                    try {
                        await this.readAutoDetectedRun(snapshot, runLogKey, tracker, session);
                    } catch (error) {
                        console.error('[PhaseSwitcherProvider] Failed to read Vanessa run log', error);
                    }
                } else if (tracker && (tracker.status === 'running' || tracker.status === 'idle')) {
                    // A crashed writer can close without the trailing newline. Only accept
                    // an unambiguous failure after a stable poll, never a partial step or count of zero.
                    const pending = tracker.pendingBytes?.toString('utf8').trim();
                    if (pending && !tracker.inTechnicalDetails && isFailedStepLogLine(pending)
                        && !/^Failed:\s*0*$/iu.test(pending)) {
                        this.consumeTrackedRunLines(tracker, [pending]);
                        this.publishTrackedRun(tracker, false);
                    } else if (this.reconcileExternalRun(tracker, session)) {
                        this.publishTrackedRun(tracker, false);
                    } else if (inactive && tracker.status === 'running') {
                        tracker.status = 'idle';
                        tracker.message = this.t('Auto-detected Vanessa run tracking paused for "{0}" after inactivity timeout.', tracker.scenarioName);
                        if (this.getActiveTrackedRunForScenario(tracker.scenarioKey) === tracker) {
                            this.applyRunningFeatureStepDecorations();
                            this.sendRunArtifactsStateToWebview();
                        }
                    }
                }
            }

            for (const existingKey of Array.from(this._vanessaRuntimeLogSnapshots.keys())) {
                if (logPaths.has(existingKey)) { continue; }
                this.removeAutoDetectedTrackedRunByKey(existingKey, 'missing');
                this._vanessaRuntimeLogSnapshots.delete(existingKey);
            }
        } finally {
            this._isVanessaRuntimeLogMonitorPolling = false;
        }
    }

    private readFailedStepDetailsFromRunLog(
        runLogPath: string,
        scenarioName?: string,
        startOffset?: number
    ): { failureSummary?: string; failureDetails?: string; failureStepDescription?: string } | null {
        if (!runLogPath) {
            return null;
        }

        let content = '';
        try {
            const tail = readFileTailSync(runLogPath, startOffset ?? 0);
            if (!tail) {
                return null;
            }
            content = tail.content.toString('utf8');
        } catch {
            return null;
        }

        return extractFailedStepDetails(content, { scenarioName });
    }

    private readStandaloneFeatureFailure(runLogPath: string, scenarioKey: ScenarioRuntimeKey, startOffset = 0): ReturnType<typeof extractFailedStep> {
        const featurePath = this._standaloneFeatureArtifacts.get(scenarioKey)?.featurePath;
        const featureContent = this.getFeatureProgressInfo(featurePath)?.lines.join('\n');
        try {
            const tail = readFileTailSync(runLogPath, startOffset);
            return tail ? extractFailedStep(tail.content.toString('utf8'), { featureContent }) : null;
        } catch { return null; }
    }

    private clearFailedFeatureStepHighlight(scenarioKey: ScenarioRuntimeKey): void {
        if (this._failedFeatureStepHighlights.delete(scenarioKey)) {
            this.applyRunningFeatureStepDecorations();
        }
    }

    private setFailedFeatureStepHighlight(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        featurePath: string,
        featureLineNumber: number,
        details?: {
            failureSummary?: string;
            failureDetails?: string;
            failureStepDescription?: string;
            runLogPath?: string;
        }
    ): void {
        const featurePathCompareKey = this.normalizeFilePathForComparison(featurePath);
        if (!featurePathCompareKey || featureLineNumber <= 0) {
            return;
        }

        const runLogPath = details?.runLogPath?.trim();
        this._failedFeatureStepHighlights.set(scenarioKey, {
            scenarioKey,
            scenarioName,
            featurePath,
            featurePathCompareKey,
            featureLineNumber,
            failureSummary: details?.failureSummary?.trim() || undefined,
            failureDetails: details?.failureDetails?.trim() || undefined,
            failureStepDescription: details?.failureStepDescription?.trim() || undefined,
            runLogPath: runLogPath && runLogPath.length > 0 ? runLogPath : undefined,
            updatedAt: Date.now()
        });
        this.applyRunningFeatureStepDecorations();
    }

    private clearFeatureStepHighlightsForScenarios(
        scenarioKeys: Iterable<ScenarioRuntimeKey>,
        options?: {
            clearRunning?: boolean;
            clearFailed?: boolean;
        }
    ): void {
        const clearRunning = options?.clearRunning !== false;
        const clearFailed = options?.clearFailed !== false;
        let runningChanged = false;
        let failedChanged = false;

        for (const scenarioKey of scenarioKeys) {
            if (clearRunning && this._runningFeatureStepHighlights.delete(scenarioKey)) {
                runningChanged = true;
            }
            if (clearFailed && this._failedFeatureStepHighlights.delete(scenarioKey)) {
                failedChanged = true;
            }
        }

        if (!runningChanged && !failedChanged) {
            return;
        }

        if (runningChanged && this._runningFeatureStepHighlights.size === 0) {
            this._runningFeatureStepRevealGuardByEditorUri.clear();
            this._lastAutoFollowLineByEditorUri.clear();
            this.setRunningFeatureStepAutoFollowEnabled(true);
        }
        this.applyRunningFeatureStepDecorations();
    }

    private clearFeatureStepHighlightsByFeaturePath(featurePath: string): void {
        const featurePathCompareKey = this.normalizeFilePathForComparison(featurePath);
        if (!featurePathCompareKey) {
            return;
        }

        let runningChanged = false;
        for (const [scenarioKey, highlight] of this._runningFeatureStepHighlights) {
            if (highlight.featurePathCompareKey !== featurePathCompareKey) {
                continue;
            }
            this._runningFeatureStepHighlights.delete(scenarioKey);
            runningChanged = true;
        }

        let failedChanged = false;
        for (const [scenarioKey, highlight] of this._failedFeatureStepHighlights) {
            if (highlight.featurePathCompareKey !== featurePathCompareKey) {
                continue;
            }
            this._failedFeatureStepHighlights.delete(scenarioKey);
            failedChanged = true;
        }

        if (!runningChanged && !failedChanged) {
            return;
        }

        if (runningChanged && this._runningFeatureStepHighlights.size === 0) {
            this._runningFeatureStepRevealGuardByEditorUri.clear();
            this._lastAutoFollowLineByEditorUri.clear();
            this.setRunningFeatureStepAutoFollowEnabled(true);
        }
        this.applyRunningFeatureStepDecorations();
    }

    private finalizeRunningFeatureStepHighlight(scenarioKey: ScenarioRuntimeKey, completeCurrent = true): void {
        const highlight = this._runningFeatureStepHighlights.get(scenarioKey);
        if (!highlight) {
            return;
        }

        let changed = false;
        if (highlight.featureLineNumber > 0) {
            if (!completeCurrent) {
                // The current visit may have interrupted a previously successful iteration.
                highlight.completedFeatureLineNumbers.delete(highlight.featureLineNumber);
            } else if (!highlight.exportCall) {
                highlight.completedFeatureLineNumbers.add(highlight.featureLineNumber);
            }
            highlight.featureLineNumber = 0;
            changed = true;
        }

        if (!changed) {
            return;
        }

        highlight.updatedAt = Date.now();
        this.applyRunningFeatureStepDecorations();
    }

    private readLastStepLocationFromRunLog(
        runLogPath: string,
        scenarioName?: string,
        startOffset?: number
    ): { featurePath?: string; featureLineNumber?: number } | null {
        if (!runLogPath) {
            return null;
        }

        let content = '';
        try {
            const tail = readFileTailSync(runLogPath, startOffset ?? 0);
            if (!tail) {
                return null;
            }
            content = tail.content.toString('utf8');
        } catch {
            return null;
        }

        const featurePath = scenarioName
            ? this.getScenarioBuildArtifact(scenarioName)?.featurePath
            : undefined;
        const featureContent = this.getFeatureProgressInfo(featurePath)?.lines.join('\n');
        const location = extractLastStepLocation(content, { scenarioName, featureContent });
        return location && featurePath && featureContent
            ? { ...location, featurePath }
            : location;
    }

    private captureFailedStepHighlight(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        runLogPath?: string
    ): void {
        const tracker = this._liveFeatureStepTrackers.get(scenarioKey);
        if (runLogPath && this._standaloneFeatureArtifacts?.has(scenarioKey)) {
            const featurePath = this._standaloneFeatureArtifacts.get(scenarioKey)?.featurePath;
            const failed = this.readStandaloneFeatureFailure(runLogPath, scenarioKey, tracker?.startOffset);
            const location = failed?.location;
            if (failed && location?.featureLineNumber && (location.featurePath || featurePath)) {
                this.setFailedFeatureStepHighlight(
                    scenarioKey, scenarioName, location.featurePath || featurePath!, location.featureLineNumber,
                    { ...failed.details, runLogPath }
                );
                return;
            }
        }
        const filterName = this._standaloneFeatureArtifacts?.has(scenarioKey) ? undefined : scenarioName;
        const failedDetails = runLogPath
            ? this.readFailedStepDetailsFromRunLog(runLogPath, filterName, tracker?.startOffset)
            : null;

        const runningHighlight = this._runningFeatureStepHighlights.get(scenarioKey);
        if (runningHighlight && runningHighlight.featureLineNumber > 0) {
            this.setFailedFeatureStepHighlight(
                scenarioKey,
                scenarioName,
                runningHighlight.featurePath,
                runningHighlight.featureLineNumber,
                {
                    failureSummary: failedDetails?.failureSummary,
                    failureDetails: failedDetails?.failureDetails,
                    failureStepDescription: failedDetails?.failureStepDescription,
                    runLogPath
                }
            );
            return;
        }

        const fromRunLog = runLogPath
            ? this.readLastStepLocationFromRunLog(runLogPath, filterName, tracker?.startOffset)
            : null;
        const featurePath = fromRunLog?.featurePath
            || this.getScenarioBuildArtifact(scenarioName, scenarioKey)?.featurePath
            || '';
        const featureLineNumber = fromRunLog?.featureLineNumber;
        if (!featurePath || !featureLineNumber) {
            return;
        }

        this.setFailedFeatureStepHighlight(
            scenarioKey,
            scenarioName,
            featurePath,
            featureLineNumber,
            {
                failureSummary: failedDetails?.failureSummary,
                failureDetails: failedDetails?.failureDetails,
                failureStepDescription: failedDetails?.failureStepDescription,
                runLogPath
            }
        );
    }

    private getLatestRunningStepForEditor(editor: vscode.TextEditor): { lineIndex: number; updatedAt: number } | null {
        if (editor.document.uri.scheme !== 'file') {
            return null;
        }
        const editorPathKey = this.normalizeFilePathForComparison(editor.document.uri.fsPath);
        if (!editorPathKey) {
            return null;
        }

        let selected: { lineIndex: number; updatedAt: number } | null = null;
        for (const highlight of this._runningFeatureStepHighlights.values()) {
            if (highlight.featurePathCompareKey !== editorPathKey) {
                continue;
            }
            const lineIndex = highlight.featureLineNumber - 1;
            if (lineIndex < 0 || lineIndex >= editor.document.lineCount) {
                continue;
            }
            if (!selected || highlight.updatedAt > selected.updatedAt) {
                selected = { lineIndex, updatedAt: highlight.updatedAt };
            }
        }

        return selected;
    }

    private revealRunningStepInEditor(editor: vscode.TextEditor, lineIndex: number): void {
        if (lineIndex < 0 || lineIndex >= editor.document.lineCount) {
            return;
        }

        const editorUriKey = editor.document.uri.toString();
        this._runningFeatureStepRevealGuardByEditorUri.set(editorUriKey, Date.now() + 350);
        editor.revealRange(editor.document.lineAt(lineIndex).range, vscode.TextEditorRevealType.InCenter);
        this._lastAutoFollowLineByEditorUri.set(editorUriKey, lineIndex);
    }

    private setRunningFeatureStepAutoFollowEnabled(enabled: boolean): void {
        if (this._isRunningFeatureStepAutoFollowEnabled === enabled) {
            return;
        }
        this._isRunningFeatureStepAutoFollowEnabled = enabled;
    }

    private updateRunningStepAction(): void {
        const editor = vscode.window.activeTextEditor;
        const visible = !!editor && !!this.getLatestRunningStepForEditor(editor);
        if (visible !== this._runningStepActionVisible) {
            this._runningStepActionVisible = visible;
            void vscode.commands.executeCommand('setContext', 'kotTestToolkit.hasRunningStep', visible);
        }
    }

    returnToRunningFeatureStepAndRelock(uri?: vscode.Uri): void {
        const visibleEditors = vscode.window.visibleTextEditors;
        const preferredEditor = uri && visibleEditors.find(editor => editor.document.uri.toString() === uri.toString());
        const preferred = preferredEditor ? this.getLatestRunningStepForEditor(preferredEditor) : null;
        if (preferredEditor && preferred) {
            this.setRunningFeatureStepAutoFollowEnabled(true);
            this.revealRunningStepInEditor(preferredEditor, preferred.lineIndex);
            return;
        }

        const activeEditor = vscode.window.activeTextEditor;
        const activeTarget = activeEditor ? this.getLatestRunningStepForEditor(activeEditor) : null;
        if (activeEditor && activeTarget) {
            this.setRunningFeatureStepAutoFollowEnabled(true);
            this.revealRunningStepInEditor(activeEditor, activeTarget.lineIndex);
            return;
        }

        for (const editor of visibleEditors) {
            const target = this.getLatestRunningStepForEditor(editor);
            if (!target) {
                continue;
            }
            this.setRunningFeatureStepAutoFollowEnabled(true);
            this.revealRunningStepInEditor(editor, target.lineIndex);
            return;
        }
    }

    private handleRunningStepVisibleRangesChanged(event: vscode.TextEditorVisibleRangesChangeEvent): void {
        if (!this._isRunningFeatureStepAutoFollowEnabled) {
            return;
        }
        if (this._runningFeatureStepHighlights.size === 0) {
            return;
        }

        const editor = event.textEditor;
        const guardUntil = this._runningFeatureStepRevealGuardByEditorUri.get(editor.document.uri.toString()) || 0;
        if (guardUntil > Date.now()) {
            return;
        }

        const target = this.getLatestRunningStepForEditor(editor);
        if (!target) {
            return;
        }

        const lineIndex = target.lineIndex;
        const isLineVisible = event.visibleRanges.some(range => range.start.line <= lineIndex && range.end.line >= lineIndex);
        if (isLineVisible) {
            return;
        }

        this.setRunningFeatureStepAutoFollowEnabled(false);
    }

    private setRunningFeatureStepHighlight(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        featurePath: string,
        featureLineNumber: number,
        iteration = 1
    ): void {
        if (this.recordRunningFeatureStep(scenarioKey, scenarioName, featurePath, featureLineNumber, iteration)) {
            this.applyRunningFeatureStepDecorations();
            this.sendRunArtifactsStateToWebview();
        }
    }

    private recordRunningFeatureStep(
        scenarioKey: ScenarioRuntimeKey, scenarioName: string, featurePath: string, featureLineNumber: number, iteration: number, exportCall = false
    ): boolean {
        const featurePathCompareKey = this.normalizeFilePathForComparison(featurePath);
        if (!featurePathCompareKey || featureLineNumber <= 0) {
            return false;
        }
        const now = Date.now();

        const previous = this._runningFeatureStepHighlights.get(scenarioKey);
        if (!previous || previous.featurePathCompareKey !== featurePathCompareKey) {
            this._runningFeatureStepHighlights.set(scenarioKey, {
                scenarioKey,
                scenarioName,
                featurePath,
                featurePathCompareKey,
                featureLineNumber,
                iteration: Math.max(1, Math.floor(iteration)),
                exportCall,
                completedFeatureLineNumbers: new Set<number>(),
                updatedAt: now
            });
            return true;
        }

        const normalizedIteration = Math.max(1, Math.floor(iteration));
        if (previous.featureLineNumber === featureLineNumber && previous.iteration === normalizedIteration) {
            return false;
        }

        if (previous.featureLineNumber === featureLineNumber) {
            previous.iteration = normalizedIteration;
            previous.updatedAt = now;
            return true;
        }

        if (previous.featureLineNumber > 0 && !previous.exportCall) {
            previous.completedFeatureLineNumbers.add(previous.featureLineNumber);
        }
        previous.exportCall = exportCall;
        previous.featurePath = featurePath;
        previous.featureLineNumber = featureLineNumber;
        previous.iteration = normalizedIteration;
        previous.updatedAt = now;
        return true;
    }

    private clearRunningFeatureStepHighlight(scenarioKey: ScenarioRuntimeKey): void {
        if (this._runningFeatureStepHighlights.delete(scenarioKey)) {
            if (this._runningFeatureStepHighlights.size === 0) {
                this._runningFeatureStepRevealGuardByEditorUri.clear();
                this._lastAutoFollowLineByEditorUri.clear();
                this.setRunningFeatureStepAutoFollowEnabled(true);
            }
            this.applyRunningFeatureStepDecorations();
        }
    }

    private buildFailedStepHoverMessage(highlights: FailedFeatureStepHighlight[]): vscode.MarkdownString | undefined {
        return buildVanessaFailureHover(highlights.map(highlight => {
            const args = encodeURIComponent(JSON.stringify([highlight.scenarioName, highlight.scenarioKey]));
            const failure = this._externalVanessa?.session.failure;
            const compareMxlUri = failure && failure.lineNumber === highlight.featureLineNumber &&
                this.normalizeFilePathForComparison(failure.filePath) === highlight.featurePathCompareKey &&
                failure.message.trim() === highlight.failureSummary?.trim() ? this._externalVanessa?.failedMxlLink?.() : undefined;
            return { ...highlight, openLogUri: `command:kotTestToolkit.openRunScenarioLog?${args}`,
                openNestedScenarioUri: `command:kotTestToolkit.openFailedNestedScenarioFromRun?${args}`, compareMxlUri };
        }), (message, ...args) => this.t(message, ...args));
    }

    public buildVanessaControlFailureHover(failure: VanessaControlFailure, document: vscode.TextDocument,
        runLogPath?: string, compareMxlUri?: string): vscode.MarkdownString | undefined {
        const scenarioName = /\.yaml$/iu.test(document.fileName) ? parseScenarioDescriptor(document.getText()).name || path.basename(document.fileName)
            : failure.scenarioName || path.basename(failure.filePath, '.feature');
        const nested = getFeatureNestedScenarioContextAtLine(document, failure.lineNumber - 1);
        const hasSourceMap = /\.feature$/iu.test(failure.filePath) && fs.existsSync(failure.filePath.replace(/\.feature$/iu, '.str'));
        const sourceArgs = [scenarioName, undefined, { featurePath: failure.filePath, lineNumber: failure.lineNumber }];
        return buildVanessaFailureHover([{ scenarioName, failureSummary: failure.message,
            failureDetails: failure.details, failureStepDescription: failure.stepDescription, compareMxlUri,
            openLogUri: runLogPath ? `command:vscode.open?${encodeURIComponent(JSON.stringify([vscode.Uri.file(runLogPath)]))}` : undefined,
            openNestedScenarioUri: nested || hasSourceMap ? `command:kotTestToolkit.openFailedNestedScenarioFromRun?${encodeURIComponent(JSON.stringify(sourceArgs))}` : undefined
        }], (message, ...args) => this.t(message, ...args));
    }

    private applyRunningFeatureStepDecorations(): void {
        this.updateRunningStepAction();
        const editors = vscode.window.visibleTextEditors;
        if (editors.length === 0) {
            return;
        }

        const currentLineIndexesByEditorUri = new Map<string, Set<number>>();
        const completedLineIndexesByEditorUri = new Map<string, Set<number>>();
        const failedLineIndexesByEditorUri = new Map<string, Set<number>>();
        const failedHighlightsByEditorUri = new Map<string, Map<number, FailedFeatureStepHighlight[]>>();
        const followTargetByEditorUri = new Map<string, { lineIndex: number; updatedAt: number }>();
        const editorsByPathKey = new Map<string, vscode.TextEditor[]>();
        for (const editor of editors) {
            const editorUriKey = editor.document.uri.toString();
            currentLineIndexesByEditorUri.set(editorUriKey, new Set<number>());
            completedLineIndexesByEditorUri.set(editorUriKey, new Set<number>());
            failedLineIndexesByEditorUri.set(editorUriKey, new Set<number>());
            failedHighlightsByEditorUri.set(editorUriKey, new Map<number, FailedFeatureStepHighlight[]>());

            if (editor.document.uri.scheme !== 'file') {
                continue;
            }
            const compareKey = this.normalizeFilePathForComparison(editor.document.uri.fsPath);
            if (!compareKey) {
                continue;
            }
            const bucket = editorsByPathKey.get(compareKey) ?? [];
            bucket.push(editor);
            editorsByPathKey.set(compareKey, bucket);
        }

        for (const highlight of this._runningFeatureStepHighlights.values()) {
            const matchingEditors = editorsByPathKey.get(highlight.featurePathCompareKey);
            if (!matchingEditors || matchingEditors.length === 0) {
                continue;
            }

            const paused = this.getActiveTrackedRunForScenario(highlight.scenarioKey)?.status === 'idle';
            const currentLineIndex = paused ? -1 : highlight.featureLineNumber - 1;
            for (const editor of matchingEditors) {
                const editorUriKey = editor.document.uri.toString();
                const currentIndexes = currentLineIndexesByEditorUri.get(editorUriKey);
                const completedIndexes = completedLineIndexesByEditorUri.get(editorUriKey);
                if (!currentIndexes || !completedIndexes) {
                    continue;
                }

                if (currentLineIndex >= 0 && currentLineIndex < editor.document.lineCount) {
                    currentIndexes.add(currentLineIndex);
                    const previousFollowTarget = followTargetByEditorUri.get(editorUriKey);
                    if (!previousFollowTarget || highlight.updatedAt > previousFollowTarget.updatedAt) {
                        followTargetByEditorUri.set(editorUriKey, {
                            lineIndex: currentLineIndex,
                            updatedAt: highlight.updatedAt
                        });
                    }
                }

                const returned = currentLineIndex >= 0 ? this._liveFeatureStepTrackers?.get(highlight.scenarioKey)?.returnedExports : undefined;
                const completed = returned?.size ? [...highlight.completedFeatureLineNumbers, ...returned] : highlight.completedFeatureLineNumbers;
                for (const completedLineNumber of completed) {
                    const completedLineIndex = completedLineNumber - 1;
                    if (completedLineIndex < 0 || completedLineIndex >= editor.document.lineCount) {
                        continue;
                    }
                    if (completedLineIndex === currentLineIndex) {
                        continue;
                    }
                    completedIndexes.add(completedLineIndex);
                }
            }
        }

        for (const highlight of this._failedFeatureStepHighlights.values()) {
            const matchingEditors = editorsByPathKey.get(highlight.featurePathCompareKey);
            if (!matchingEditors || matchingEditors.length === 0) {
                continue;
            }

            const failedLineIndex = highlight.featureLineNumber - 1;
            for (const editor of matchingEditors) {
                if (failedLineIndex < 0 || failedLineIndex >= editor.document.lineCount) {
                    continue;
                }
                const editorUriKey = editor.document.uri.toString();
                const failedIndexes = failedLineIndexesByEditorUri.get(editorUriKey);
                if (failedIndexes) {
                    failedIndexes.add(failedLineIndex);
                }
                const failedHighlightMap = failedHighlightsByEditorUri.get(editorUriKey);
                if (failedHighlightMap) {
                    const lineHighlights = failedHighlightMap.get(failedLineIndex) || [];
                    lineHighlights.push(highlight);
                    failedHighlightMap.set(failedLineIndex, lineHighlights);
                }
            }
        }

        for (const editor of editors) {
            const editorUriKey = editor.document.uri.toString();
            const currentIndexes = currentLineIndexesByEditorUri.get(editorUriKey) ?? new Set<number>();
            const completedIndexes = completedLineIndexesByEditorUri.get(editorUriKey) ?? new Set<number>();
            const failedIndexes = failedLineIndexesByEditorUri.get(editorUriKey) ?? new Set<number>();

            const currentSorted = Array.from(currentIndexes).sort((left, right) => left - right);
            const currentRanges = currentSorted
                .filter(lineIndex => !failedIndexes.has(lineIndex))
                .map(lineIndex => editor.document.lineAt(lineIndex).range);

            const completedSorted = Array.from(completedIndexes)
                .filter(lineIndex => !currentIndexes.has(lineIndex) && !failedIndexes.has(lineIndex))
                .sort((left, right) => left - right);
            const completedRanges = completedSorted
                .map(lineIndex => editor.document.lineAt(lineIndex).range);
            const failedSorted = Array.from(failedIndexes).sort((left, right) => left - right);
            const failedHighlightMap = failedHighlightsByEditorUri.get(editorUriKey);
            const failedRanges: Array<{ range: vscode.Range; hoverMessage?: vscode.MarkdownString }> = failedSorted
                .map(lineIndex => {
                    const range = editor.document.lineAt(lineIndex).range;
                    const lineHighlights = failedHighlightMap?.get(lineIndex) || [];
                    const hoverMessage = this.buildFailedStepHoverMessage(lineHighlights);
                    return hoverMessage
                        ? { range, hoverMessage }
                        : { range };
                });

            this._featureExecutionHighlighter.renderMany(editor, [
                ...currentRanges.map(range => ({ range, status: 'running' as const })),
                ...completedRanges.map(range => ({ range, status: 'passed' as const })),
                ...failedRanges.map(item => ({ range: item.range, status: 'failed' as const,
                    hoverMessage: item.hoverMessage, hoverPriority: 2 }))
            ]);

            const followTarget = followTargetByEditorUri.get(editorUriKey);
            if (!followTarget) {
                this._lastAutoFollowLineByEditorUri.delete(editorUriKey);
                continue;
            }
            if (!this._isRunningFeatureStepAutoFollowEnabled) {
                continue;
            }
            if (failedIndexes.has(followTarget.lineIndex)) {
                continue;
            }

            const previousLine = this._lastAutoFollowLineByEditorUri.get(editorUriKey);
            if (previousLine === followTarget.lineIndex) {
                continue;
            }

            this.revealRunningStepInEditor(editor, followTarget.lineIndex);
        }
    }

    private applyFeatureStepSyncLogLine(tracker: LiveFeatureStepTrackerState, line: string): boolean | undefined {
        if (isRunLogDiagnosticLine(tracker, line)) { return; }
        const standalone = this._standaloneFeatureArtifacts?.has(tracker.scenarioKey) === true || this._mcpFeatureRuns?.has(tracker.scenarioKey) === true;
        const featurePathFromLine = extractFeaturePathFromRunLogLine(line);
        if (featurePathFromLine) {
            tracker.currentFeaturePathFromLog = featurePathFromLine;
        }

        const scenarioNameFromLine = extractScenarioNameFromRunLogLine(line);
        if (scenarioNameFromLine) {
            tracker.currentScenarioNameFromLog = scenarioNameFromLine;
            if (standalone || areScenarioNamesEqual(scenarioNameFromLine, tracker.scenarioName)) {
                const mappedPath = tracker.featurePathFromLog
                    ? tracker.session?.resolveRunLogLocation?.(tracker.featurePathFromLog, tracker.currentFeaturePathFromLog)?.featurePath
                    : undefined;
                tracker.featurePathFromLog = mappedPath || tracker.currentFeaturePathFromLog || tracker.featurePathFromLog;
            }
        }

        if (featurePathFromLine || scenarioNameFromLine || isFailedStepLogLine(line)) {
            tracker.exportVisit = undefined;
            tracker.previousCallerLine = undefined;
        }
        const step = extractRunLogStep(line);
        if (!step) {
            return;
        }
        const previousCallerLine = tracker.previousCallerLine;
        tracker.previousCallerLine = undefined;

        if (!standalone && tracker.currentScenarioNameFromLog
            && !areScenarioNamesEqual(tracker.currentScenarioNameFromLog, tracker.scenarioName)) {
            return;
        }

        const expectedFeaturePath = this.resolveReadableFeaturePathForTracking(
            tracker.scenarioName,
            tracker.scenarioKey,
            tracker.featurePathFromLog
        );
        if (!expectedFeaturePath) {
            return;
        }

        // Guard against mixed live logs from parallel runs:
        // when scenario marker is absent, do not apply step lines that belong
        // to a different feature path than the one expected for this scenario.
        const runtimeLocation = tracker.session?.resolveRunLogLocation?.(expectedFeaturePath, tracker.currentFeaturePathFromLog, step.lineNumber);
        if ((standalone || !tracker.currentScenarioNameFromLog) && tracker.currentFeaturePathFromLog) {
            const isSameFeature = Boolean(runtimeLocation) || this.areFeaturePathsEquivalentForTracking(
                expectedFeaturePath,
                tracker.currentFeaturePathFromLog
            );
            if (!isSameFeature) {
                return;
            }
        }

        if (this.isTrackedRunSelectedForScenario(tracker.scenarioKey)) {
            return;
        }

        const visit = tracker.exportVisit;
        const call = tracker.session?.logExportCall(expectedFeaturePath, step.lineNumber, step.stepText, visit?.child, previousCallerLine);
        tracker.exportVisit = call?.child ? { child: call.child, lastChild: call.lastChild } : undefined;
        const featureLineNumber = call ? call.lineNumber : (runtimeLocation ? runtimeLocation.lineNumber : step.lineNumber);
        if (!featureLineNumber || !call && !this.isRunLogStepCompatibleWithFeature(expectedFeaturePath, featureLineNumber, line)) { return; }
        if (!call && step.stepText) { tracker.previousCallerLine = featureLineNumber; }
        // The next caller step after all children marks a return. Keep this live
        // decoration separate from the final, result-backed status of the call.
        if (visit?.lastChild && visit.child.lineNumber !== featureLineNumber) {
            (tracker.returnedExports ??= new Set()).add(visit.child.lineNumber);
        }
        tracker.returnedExports?.delete(featureLineNumber);
        // Several library children are one visit to the calling line.
        if (call && this._runningFeatureStepHighlights.get(tracker.scenarioKey)?.featureLineNumber === featureLineNumber) { return; }
        const iteration = this.recordFeatureLineVisit(
            tracker.featureLineVisitCounts,
            expectedFeaturePath,
            featureLineNumber
        );

        return this.recordRunningFeatureStep(
            tracker.scenarioKey,
            tracker.scenarioName,
            expectedFeaturePath,
            featureLineNumber,
            iteration,
            !!call
        );
    }

    private stopFeatureStepTracker(
        scenarioKey: ScenarioRuntimeKey,
        options?: {
            preserveHighlight?: boolean;
        }
    ): void {
        const tracker = this._liveFeatureStepTrackers.get(scenarioKey);
        if (tracker) {
            clearInterval(tracker.timer);
            this._liveFeatureStepTrackers.delete(scenarioKey);
        }
        if (options?.preserveHighlight) {
            this.finalizeRunningFeatureStepHighlight(scenarioKey);
            return;
        }
        this.clearRunningFeatureStepHighlight(scenarioKey);
    }

    private stopAllFeatureStepTrackers(): void {
        for (const scenarioKey of Array.from(this._liveFeatureStepTrackers.keys())) {
            this.stopFeatureStepTracker(scenarioKey);
        }
        let decorationsChanged = false;
        if (this._failedFeatureStepHighlights.size > 0) {
            this._failedFeatureStepHighlights.clear();
            decorationsChanged = true;
        }
        if (this._runningFeatureStepHighlights.size > 0) {
            this._runningFeatureStepHighlights.clear();
            decorationsChanged = true;
        }
        if (decorationsChanged) {
            this._runningFeatureStepRevealGuardByEditorUri.clear();
            this._lastAutoFollowLineByEditorUri.clear();
            this.setRunningFeatureStepAutoFollowEnabled(true);
            this.applyRunningFeatureStepDecorations();
        }
    }

    private async pollFeatureStepTracker(scenarioKey: ScenarioRuntimeKey): Promise<void> {
        const tracker = this._liveFeatureStepTrackers.get(scenarioKey);
        if (!tracker || tracker.pendingPoll) { return tracker?.pendingPoll; }
        tracker.pendingPoll = this.readFeatureStepTracker(tracker);
        try { await tracker.pendingPoll; }
        finally { tracker.pendingPoll = undefined; }
    }

    private async readFeatureStepTracker(tracker: LiveFeatureStepTrackerState): Promise<void> {
        const { scenarioKey } = tracker;
        try {
            const runState = this._scenarioExecutionStates.get(scenarioKey);
            const isRunning = runState?.status === 'running' || !!this._mcpFeatureRuns?.has(scenarioKey);
            const tail = await readFileTail(tracker.runLogPath, tracker.lastLength);
            if (this._liveFeatureStepTrackers.get(scenarioKey) !== tracker) {
                return;
            }
            if (!tail) {
                if (!isRunning) {
                    this.stopFeatureStepTracker(scenarioKey, { preserveHighlight: true });
                }
                return;
            }

            if (tail.wasTruncated) {
                tracker.startOffset = 0;
                tracker.pendingTail = '';
                tracker.featureLineVisitCounts.clear();
                tracker.inTechnicalDetails = false;
                tracker.exportVisit = undefined;
                tracker.previousCallerLine = undefined;
                tracker.returnedExports?.clear();
            }

            if (tail.content.byteLength > 0) {
                const chunk = tail.content.toString('utf8');
                const chunkWithPendingTail = tracker.pendingTail + chunk;
                const endsWithNewline = /\r?\n$/.test(chunkWithPendingTail);
                const lines = chunkWithPendingTail.split(/\r\n|\r|\n/);

                tracker.pendingTail = endsWithNewline ? '' : (lines.pop() || '');
                if (endsWithNewline && lines.length > 0 && lines[lines.length - 1] === '') {
                    lines.pop();
                }
                let highlightChanged = false;
                for (const line of lines) {
                    if (this.applyFeatureStepSyncLogLine(tracker, line)) { highlightChanged = true; }
                }
                if (highlightChanged) {
                    const current = this._runningFeatureStepHighlights.get(scenarioKey);
                    if (tracker.returnedExports?.size && tracker.session) {
                        const valid = await tracker.session.logExportSourcesCurrent();
                        if (this._liveFeatureStepTrackers.get(scenarioKey) !== tracker) { return; }
                        if (!valid) { tracker.returnedExports.clear(); }
                    }
                    if (current && tracker.session) {
                        const completed = tracker.returnedExports?.size
                            ? new Set([...current.completedFeatureLineNumbers, ...tracker.returnedExports]) : current.completedFeatureLineNumbers;
                        tracker.session.followRunLog(current.featurePath, current.featureLineNumber, completed);
                    }
                    this.applyRunningFeatureStepDecorations();
                    this.sendRunArtifactsStateToWebview();
                }
            }
            tracker.lastLength = tail.currentLength;

            if (!isRunning) {
                this.stopFeatureStepTracker(scenarioKey, { preserveHighlight: true });
            }
        } catch (error) {
            console.error(`[PhaseSwitcherProvider] Failed to poll run log for "${tracker.scenarioName}":`, error);
        }
    }

    private startFeatureStepTracker(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        runLogPath?: string,
        initialFeaturePath?: string
    ): void {
        this.stopFeatureStepTracker(scenarioKey);

        const normalizedRunLogPath = runLogPath?.trim();
        if (!normalizedRunLogPath) {
            return;
        }
        let startOffset = 0;
        try {
            if (fs.existsSync(normalizedRunLogPath)) {
                startOffset = fs.statSync(normalizedRunLogPath).size;
            }
        } catch {
            startOffset = 0;
        }

        let tracker: LiveFeatureStepTrackerState;
        tracker = {
            scenarioKey,
            scenarioName,
            runLogPath: normalizedRunLogPath,
            timer: setInterval(
                () => void this.pollFeatureStepTracker(tracker.scenarioKey),
                this.getLiveRunLogRefreshIntervalMs()
            ),
            startOffset,
            lastLength: startOffset,
            pendingTail: '',
            featurePathFromLog: initialFeaturePath?.trim() || undefined,
            currentFeaturePathFromLog: undefined,
            currentScenarioNameFromLog: undefined,
            featureLineVisitCounts: new Map<string, number>()
        };
        this._liveFeatureStepTrackers.set(scenarioKey, tracker);
        void this.pollFeatureStepTracker(scenarioKey);
    }

    private stopTrackedRunTimer(tracker: ExternalTrackedRunState): void {
        if (tracker.timer) {
            clearInterval(tracker.timer);
            tracker.timer = null;
        }
    }

    private refreshScenarioHighlightsBySelectedRunSource(scenarioKey: ScenarioRuntimeKey): void {
        const activeTrackedRun = this.getActiveTrackedRunForScenario(scenarioKey);
        const runState = this._scenarioExecutionStates.get(scenarioKey);
        const scenarioName = activeTrackedRun?.scenarioName
            || runState?.scenarioName
            || this.getScenarioNameForRuntimeKey(scenarioKey);
        if (!scenarioName) {
            this.clearFailedFeatureStepHighlight(scenarioKey);
            this.clearRunningFeatureStepHighlight(scenarioKey);
            return;
        }
        if (activeTrackedRun) {
            if (activeTrackedRun.status === 'failed') {
                const featurePath = activeTrackedRun.latestFeaturePath
                    || this.getScenarioBuildArtifact(scenarioName, scenarioKey)?.featurePath
                    || '';
                const featureLineNumber = activeTrackedRun.latestFeatureLineNumber;
                this.finalizeRunningFeatureStepHighlight(scenarioKey);
                if (featurePath && featureLineNumber && featureLineNumber > 0) {
                    this.setFailedFeatureStepHighlight(
                        scenarioKey,
                        scenarioName,
                        featurePath,
                        featureLineNumber,
                        {
                            failureSummary: activeTrackedRun.failureSummary,
                            failureDetails: activeTrackedRun.failureDetails,
                            failureStepDescription: activeTrackedRun.failureStepDescription,
                            runLogPath: activeTrackedRun.runLogPath
                        }
                    );
                } else {
                    this.clearFailedFeatureStepHighlight(scenarioKey);
                }
                return;
            }

            this.clearFailedFeatureStepHighlight(scenarioKey);
            if (activeTrackedRun.status === 'passed') {
                this.finalizeRunningFeatureStepHighlight(scenarioKey);
            } else if (activeTrackedRun.status === 'idle') {
                this.applyRunningFeatureStepDecorations();
            } else if (activeTrackedRun.latestFeaturePath && activeTrackedRun.latestFeatureLineNumber) {
                this.setRunningFeatureStepHighlight(
                    scenarioKey,
                    scenarioName,
                    activeTrackedRun.latestFeaturePath,
                    activeTrackedRun.latestFeatureLineNumber,
                    activeTrackedRun.latestFeatureIteration
                );
            } else {
                this.clearRunningFeatureStepHighlight(scenarioKey);
            }
            return;
        }

        if (runState?.status === 'running') {
            this.clearFailedFeatureStepHighlight(scenarioKey);
            if (runState.runLogPath) {
                const fromRunLog = this.readLastStepLocationFromRunLog(runState.runLogPath,
                    this._standaloneFeatureArtifacts?.has(scenarioKey) ? undefined : scenarioName);
                const featurePath = fromRunLog?.featurePath
                    || this.getScenarioBuildArtifact(scenarioName, scenarioKey)?.featurePath;
                const featureLineNumber = fromRunLog?.featureLineNumber;
                if (featurePath && featureLineNumber) {
                    this.setRunningFeatureStepHighlight(scenarioKey, scenarioName, featurePath, featureLineNumber);
                }
            }
            return;
        }

        if (runState?.status === 'failed') {
            this.captureFailedStepHighlight(scenarioKey, scenarioName, runState.runLogPath);
            this.finalizeRunningFeatureStepHighlight(scenarioKey);
            return;
        }

        if (runState?.status === 'passed') {
            this.clearFailedFeatureStepHighlight(scenarioKey);
            this.finalizeRunningFeatureStepHighlight(scenarioKey);
            return;
        }

        this.clearFailedFeatureStepHighlight(scenarioKey);
        this.clearRunningFeatureStepHighlight(scenarioKey);
    }

    private setActiveTrackedRunForScenario(
        scenarioKey: ScenarioRuntimeKey,
        runLogKey?: string,
        options?: { refreshHighlights?: boolean; notifyWebview?: boolean }
    ): void {
        const trackedRuns = this.getTrackedRunsMapForScenario(scenarioKey);
        if (!trackedRuns || trackedRuns.size === 0 || !runLogKey || !trackedRuns.has(runLogKey)) {
            this._activeTrackedRunKeyByScenario.delete(scenarioKey);
        } else {
            this._activeTrackedRunKeyByScenario.set(scenarioKey, runLogKey);
        }

        this.stopLiveRunLogWatcher(scenarioKey, { disposeChannel: true });
        if (options?.refreshHighlights !== false) {
            this.refreshScenarioHighlightsBySelectedRunSource(scenarioKey);
        }
        if (options?.notifyWebview !== false) {
            this.sendRunArtifactsStateToWebview();
        }
    }

    private applyTrackedRunStepSyncLogLine(tracker: ExternalTrackedRunState, line: string): boolean | undefined {
        if (isRunLogDiagnosticLine(tracker, line)) { return; }
        const featurePathFromLine = extractFeaturePathFromRunLogLine(line);
        if (featurePathFromLine) {
            tracker.currentFeaturePathFromLog = featurePathFromLine;
        }

        const scenarioNameFromLine = extractScenarioNameFromRunLogLine(line);
        if (scenarioNameFromLine) {
            tracker.currentScenarioNameFromLog = scenarioNameFromLine;
            if (!tracker.expectedScenarioName) {
                if (!tracker.featurePathFromLog) {
                    tracker.featurePathFromLog = tracker.currentFeaturePathFromLog || tracker.featurePathFromLog;
                }
            } else if (areScenarioNamesEqual(scenarioNameFromLine, tracker.expectedScenarioName)) {
                tracker.featurePathFromLog = tracker.currentFeaturePathFromLog || tracker.featurePathFromLog;
            }
        }

        const featureLineNumber = extractFeatureLineNumberFromRunLogLine(line);
        if (!featureLineNumber) {
            return;
        }

        if (tracker.expectedScenarioName
            && tracker.currentScenarioNameFromLog
            && !areScenarioNamesEqual(tracker.currentScenarioNameFromLog, tracker.expectedScenarioName)) {
            return;
        }

        const expectedFeaturePath = this.resolveReadableFeaturePathForTracking(
            tracker.scenarioName,
            tracker.scenarioKey,
            tracker.featurePathFromLog
        );
        if (!expectedFeaturePath) {
            return;
        }

        if (!tracker.currentScenarioNameFromLog && tracker.currentFeaturePathFromLog) {
            const isSameFeature = this.areFeaturePathsEquivalentForTracking(
                expectedFeaturePath,
                tracker.currentFeaturePathFromLog
            );
            if (!isSameFeature) {
                return;
            }
        }

        if (!this.isRunLogStepCompatibleWithFeature(expectedFeaturePath, featureLineNumber, line)) {
            return;
        }

        const iteration = this.recordFeatureLineVisit(
            tracker.featureLineVisitCounts,
            expectedFeaturePath,
            featureLineNumber
        );

        tracker.latestFeaturePath = expectedFeaturePath;
        tracker.latestFeatureLineNumber = featureLineNumber;
        tracker.latestFeatureIteration = iteration;
        tracker.updatedAt = Date.now();

        const isActiveTrackedRun = this.getActiveTrackedRunForScenario(tracker.scenarioKey)?.runLogKey === tracker.runLogKey;
        if (isActiveTrackedRun && tracker.status === 'running') {
            return this.recordRunningFeatureStep(
                tracker.scenarioKey,
                tracker.scenarioName,
                expectedFeaturePath,
                featureLineNumber,
                iteration
            );
        }
    }

    private async readAutoDetectedRun(snapshot: VanessaRuntimeLogSnapshot, key: string,
        previous: ExternalTrackedRunState | undefined, session?: VanessaControlSession['snapshot']): Promise<void> {
        const tail = await readCheckedFileTail(snapshot.runLogPath, previous?.checkpoint);
        if (!tail || this._vanessaRuntimeLogSnapshots.get(key) !== snapshot
            || this.findTrackedRunByRunLogKey(key)?.tracker !== previous) { return; }
        snapshot.retryRead = false;
        if (previous?.origin === 'manual' || this.isInternalRunningStateUsingRunLog(key)) { return; }

        if (session !== this._externalVanessa?.session.snapshot) { session = undefined; }
        const run = session?.execution;
        const changedRun = previous?.externalRun && session?.generation === previous.externalRun.generation
            && run?.external && run.status === 'running' && run.runId && run.runId !== previous.externalRun.runId;
        const reset = tail.wasTruncated || changedRun;
        const pending = reset ? undefined : previous?.pendingBytes;
        const batch = splitVanessaLogBatch(tail.content, pending, !reset && !!previous?.latestFeatureLineNumber);
        let tracker = previous;
        if (tracker && (reset || batch.restart)) {
            this.removeAutoDetectedTrackedRunByKey(key, 'replaced');
            tracker = undefined;
        }
        if (!tracker) {
            // A repeated Start or a new MCP run may omit the unchanged feature header.
            const sameFeature = previous && !tail.wasTruncated && !/^\s*(?:Фича|Feature)\s*:/imu.test(batch.text)
                && (changedRun ? this.normalizeFilePathForComparison(run.filePath)
                    === this.normalizeFilePathForComparison(previous.featurePathFromLog ?? '') : /^\s*Start:\s*\d/iu.test(batch.text));
            const target = sameFeature && previous ? {
                scenarioKey: previous.scenarioKey, scenarioName: previous.scenarioName,
                initialFeaturePath: previous.featurePathFromLog, expectedScenarioName: previous.expectedScenarioName
            } : batch.text && this.resolveScenarioForAutoDetectedVanessaLog(snapshot.runLogPath, batch.text);
            if (!target) {
                // A replacement may have been written only partially. Accept its very next write.
                if (previous) {
                    snapshot.startupFreshUpdateCount = this.getVanessaAutoDetectMinStartupUpdates();
                    this.sendRunArtifactsStateToWebview();
                }
                return;
            }
            tracker = this.startTrackedRunLogWatcher(target.scenarioKey, target.scenarioName, snapshot.runLogPath, {
                initialFeaturePath: target.initialFeaturePath, expectedScenarioName: target.expectedScenarioName,
                origin: 'autoDetected', activate: this.shouldAutoActivateTrackedRun(target.scenarioKey, key)
            });
            tracker.startOffset = tail.currentLength - tail.content.length - (pending?.length ?? 0) + batch.skippedBytes;
            snapshot.startupFreshUpdateCount = 0;
        }
        tracker.checkpoint = tail.checkpoint;
        tracker.pendingBytes = batch.remainder;
        tracker.lastLength = tail.currentLength;
        if (!batch.text) { return; }
        const resumed = tracker.status === 'idle';
        if (resumed) {
            tracker.status = 'running';
            tracker.message = this.t('Run in progress');
        }
        const changed = this.consumeTrackedRunLines(tracker, batch.text.split(/\r\n|\r|\n/u));
        this.reconcileExternalRun(tracker, session);
        this.publishTrackedRun(tracker, changed || resumed);
    }

    private reconcileExternalRun(tracker: ExternalTrackedRunState, session?: VanessaControlSession['snapshot']): boolean {
        const run = session?.execution;
        const feature = tracker.currentFeaturePathFromLog || tracker.featurePathFromLog;
        if (!session || !run?.external || !run.runId || !feature
            || this.normalizeFilePathForComparison(feature) !== this.normalizeFilePathForComparison(run.filePath)
            || tracker.status === 'failed' || tracker.status === 'passed') { return false; }
        if (session.status === 'running' && run.status === 'running' && tracker.status === 'running') {
            tracker.externalRun ??= { generation: session.generation, runId: run.runId };
        }
        if (session.status !== 'ready' || tracker.externalRun?.generation !== session.generation
            || tracker.externalRun.runId !== run.runId || (run.status !== 'passed' && run.status !== 'failed')) { return false; }
        tracker.status = run.status;
        tracker.updatedAt = Date.now();
        tracker.message = this.getRunStatusLabel(run.status);
        const failed = run.steps?.find(step => step.status === 'failed');
        if (run.status === 'failed' && failed) {
            tracker.latestFeatureLineNumber = failed.lineNumber;
            tracker.latestFeaturePath = feature;
        }
        return true;
    }

    private consumeTrackedRunLines(tracker: ExternalTrackedRunState, lines: string[]): boolean {
        let highlightChanged = false;
        for (const line of lines) {
            if (tracker.status === 'running' && this.applyTrackedRunStepSyncLogLine(tracker, line)) {
                highlightChanged = true;
            }
            const summary = extractFailedSummaryFromLogLine(line);
            if (summary || (tracker.origin === 'autoDetected' && !tracker.inTechnicalDetails && isFailedStepLogLine(line))) {
                tracker.message = summary?.summaryLine ?? line.trim();
                tracker.status = summary?.failedCount === 0 ? 'passed' : 'failed';
                tracker.updatedAt = Date.now();
                if (tracker.status === 'failed' && tracker.origin === 'autoDetected') { tracker.failureBlock ??= []; }
            }
            if (tracker.failureBlock && tracker.failureBlock.length < 400) { tracker.failureBlock.push(line); }
        }
        if (tracker.status === 'failed' && tracker.failureBlock) {
            const failure = extractFailedStep(tracker.failureBlock.join('\n'));
            if (failure) { Object.assign(tracker, failure.details); }
        }
        return highlightChanged;
    }

    private publishTrackedRun(tracker: ExternalTrackedRunState, highlightChanged: boolean): void {
        if (this.getActiveTrackedRunForScenario(tracker.scenarioKey) === tracker) {
            this.refreshScenarioHighlightsBySelectedRunSource(tracker.scenarioKey);
            if (highlightChanged && tracker.status === 'running') { this.applyRunningFeatureStepDecorations(); }
        }
        if (tracker.status !== 'running') { this.stopTrackedRunTimer(tracker); }
        this.sendRunArtifactsStateToWebview();
    }

    private async pollTrackedRunLogWatcher(scenarioKey: ScenarioRuntimeKey, runLogKey: string): Promise<void> {
        const tracker = this.getTrackedRunsMapForScenario(scenarioKey)?.get(runLogKey);
        if (!tracker || tracker.isPolling) {
            return;
        }
        tracker.isPolling = true;

        try {
            const tail = await readFileTail(tracker.runLogPath, tracker.lastLength);
            if (this.getTrackedRunsMapForScenario(scenarioKey)?.get(runLogKey) !== tracker) {
                return;
            }
            if (!tail) {
                return;
            }

            if (tail.wasTruncated) {
                tracker.startOffset = 0;
                tracker.pendingTail = '';
                tracker.featureLineVisitCounts.clear();
                tracker.inTechnicalDetails = false;
                tracker.latestFeatureIteration = undefined;
            }

            tracker.lastLength = tail.currentLength;
            const lines = (tracker.pendingTail + tail.content.toString('utf8')).split(/\r\n|\r|\n/u);
            tracker.pendingTail = lines.pop() ?? '';
            if (!lines.length) { return; }
            const changed = this.consumeTrackedRunLines(tracker, lines);
            // Manual tracking can attach after several scenarios, including successes after the failed one.
            if (tracker.status === 'failed') {
                if (this._standaloneFeatureArtifacts?.has(scenarioKey)) {
                    const failure = this.readStandaloneFeatureFailure(tracker.runLogPath, scenarioKey, tracker.startOffset);
                    if (failure) {
                        Object.assign(tracker, failure.details);
                        tracker.latestFeaturePath = failure.location?.featurePath;
                        tracker.latestFeatureLineNumber = failure.location?.featureLineNumber;
                        tracker.latestFeatureIteration = failure.location?.iteration;
                    }
                } else {
                    Object.assign(tracker, this.readFailedStepDetailsFromRunLog(tracker.runLogPath,
                        tracker.expectedScenarioName, tracker.startOffset));
                }
            }
            this.publishTrackedRun(tracker, changed);
        } catch (error) {
            console.error(`[PhaseSwitcherProvider] Failed to poll tracked run log for "${tracker.scenarioName}":`, error);
        } finally {
            tracker.isPolling = false;
        }
    }

    private startTrackedRunLogWatcher(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        runLogPath: string,
        options?: {
            initialFeaturePath?: string;
            expectedScenarioName?: string;
            origin?: 'manual' | 'autoDetected';
            activate?: boolean;
        }
    ): ExternalTrackedRunState {
        const normalizedRunLogPath = runLogPath.trim();
        const runLogKey = this.getRunLogTrackingKey(normalizedRunLogPath);
        const trackedRuns = this.getTrackedRunsMapForScenario(
            scenarioKey,
            { createIfMissing: true }
        )!;
        const existing = trackedRuns.get(runLogKey);
        if (existing) {
            existing.featurePathFromLog = options?.initialFeaturePath?.trim() || existing.featurePathFromLog;
            if (options?.expectedScenarioName?.trim()) {
                existing.expectedScenarioName = options.expectedScenarioName.trim();
            }
            if (options?.origin !== 'autoDetected') {
                existing.origin = 'manual';
                existing.pendingTail = existing.pendingBytes?.toString('utf8') ?? existing.pendingTail;
                existing.pendingBytes = undefined;
            }
            if (existing.status === 'idle') { existing.status = 'running'; }
            if (!existing.timer && existing.status === 'running') {
                existing.timer = setInterval(
                    () => void this.pollTrackedRunLogWatcher(existing.scenarioKey, runLogKey),
                    this.getLiveRunLogRefreshIntervalMs()
                );
            }
            if (options?.activate !== false) {
                this.setActiveTrackedRunForScenario(scenarioKey, runLogKey);
            }
            void this.pollTrackedRunLogWatcher(scenarioKey, runLogKey);
            return existing;
        }

        const tracker: ExternalTrackedRunState = {
            scenarioKey,
            scenarioName,
            expectedScenarioName: options?.expectedScenarioName?.trim() || undefined,
            runLogPath: normalizedRunLogPath,
            runLogKey,
            origin: options?.origin || 'manual',
            timer: null,
            startOffset: 0,
            lastLength: 0,
            pendingTail: '',
            isPolling: false,
            status: 'running',
            updatedAt: Date.now(),
            message: this.t('Run in progress'),
            featurePathFromLog: options?.initialFeaturePath?.trim() || undefined,
            currentFeaturePathFromLog: undefined,
            currentScenarioNameFromLog: undefined,
            latestFeaturePath: undefined,
            latestFeatureLineNumber: undefined,
            latestFeatureIteration: undefined,
            featureLineVisitCounts: new Map<string, number>(),
            failureSummary: undefined,
            failureDetails: undefined,
            failureStepDescription: undefined
        };

        trackedRuns.set(runLogKey, tracker);
        if (options?.activate !== false) {
            this.setActiveTrackedRunForScenario(scenarioKey, runLogKey, { refreshHighlights: true, notifyWebview: false });
        }
        if (tracker.origin === 'manual') {
            tracker.timer = setInterval(
                () => void this.pollTrackedRunLogWatcher(tracker.scenarioKey, runLogKey),
                this.getLiveRunLogRefreshIntervalMs()
            );
            void this.pollTrackedRunLogWatcher(scenarioKey, runLogKey);
            this.sendRunArtifactsStateToWebview();
        }
        return tracker;
    }

    private clearTrackedRunLogWatchersForScenario(scenarioKey: ScenarioRuntimeKey): void {
        const trackedRuns = this.getTrackedRunsMapForScenario(scenarioKey);
        if (trackedRuns) {
            for (const tracker of trackedRuns.values()) {
                this.stopTrackedRunTimer(tracker);
            }
            trackedRuns.clear();
        }
        this._externalTrackedRunsByScenario.delete(scenarioKey);
        this._activeTrackedRunKeyByScenario.delete(scenarioKey);
        this.stopLiveRunLogWatcher(scenarioKey, { disposeChannel: true });
        this.refreshScenarioHighlightsBySelectedRunSource(scenarioKey);
    }

    private stopAllTrackedRunLogWatchers(): void {
        for (const scenarioKey of Array.from(this._externalTrackedRunsByScenario.keys())) {
            this.clearTrackedRunLogWatchersForScenario(scenarioKey);
        }
    }

    private getScenarioDisplayedRunState(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        artifact?: ScenarioBuildArtifact
    ): ScenarioDisplayedRunState {
        const activeTrackedRun = this.getActiveTrackedRunForScenario(scenarioKey);
        if (activeTrackedRun) {
            const progressCurrentLine = activeTrackedRun.latestFeatureLineNumber;
            let progressTotalLines: number | undefined;
            let progressPercent: number | undefined;
            if (activeTrackedRun.status === 'running'
                && progressCurrentLine
                && progressCurrentLine > 0) {
                const progressInfo = this.getFeatureProgressInfo(
                    activeTrackedRun.latestFeaturePath || artifact?.featurePath
                );
                if (progressInfo?.lineCount && progressInfo.lineCount > 0) {
                    progressTotalLines = progressInfo.lineCount;
                    const boundedLine = Math.min(Math.max(1, progressCurrentLine), progressInfo.lineCount);
                    progressPercent = Math.min(100, Math.max(0, Math.round((boundedLine / progressInfo.lineCount) * 100)));
                }
            }

            return {
                status: activeTrackedRun.status,
                message: activeTrackedRun.message || this.t('Tracking log: {0}', activeTrackedRun.runLogPath),
                updatedAt: activeTrackedRun.updatedAt,
                runLogPath: activeTrackedRun.runLogPath,
                source: 'tracked',
                progressCurrentLine,
                progressTotalLines,
                progressPercent,
                progressIteration: activeTrackedRun.latestFeatureIteration
            };
        }

        const executionState = this._scenarioExecutionStates.get(scenarioKey);
        const rawRunStatus = executionState?.status || 'idle';
        const runLogPath = executionState?.runLogPath?.trim();
        const runningHighlight = this._runningFeatureStepHighlights.get(scenarioKey);
        let progressCurrentLine: number | undefined;
        let progressTotalLines: number | undefined;
        let progressPercent: number | undefined;
        const currentLine = runningHighlight?.featureLineNumber ?? executionState?.currentLine;
        if (rawRunStatus === 'running' && executionState?.progress?.total) {
            // MCP counts executable steps. Never use this number for editor positioning.
            progressCurrentLine = executionState.progress.completed;
            progressTotalLines = executionState.progress.total;
            progressPercent = Math.round(100 * progressCurrentLine / progressTotalLines);
        } else if (rawRunStatus === 'running' && currentLine && currentLine > 0) {
            progressCurrentLine = currentLine;
            const progressInfo = this.getFeatureProgressInfo(runningHighlight?.featurePath || artifact?.featurePath);
            if (progressInfo?.lineCount && progressInfo.lineCount > 0) {
                progressTotalLines = progressInfo.lineCount;
                const boundedLine = Math.min(Math.max(1, progressCurrentLine), progressInfo.lineCount);
                progressPercent = Math.min(100, Math.max(0, Math.round((boundedLine / progressInfo.lineCount) * 100)));
            }
        }

        return {
            status: rawRunStatus,
            message: executionState?.message,
            updatedAt: executionState?.updatedAt,
            runLogPath,
            source: rawRunStatus === 'idle' ? undefined : 'internal',
            progressCurrentLine,
            progressTotalLines,
            progressPercent,
            progressIteration: runningHighlight?.iteration
        };
    }

    private getSelectedRunLogPathForScenario(scenarioKey: ScenarioRuntimeKey): string | undefined {
        const activeTrackedRun = this.getActiveTrackedRunForScenario(scenarioKey);
        if (activeTrackedRun?.runLogPath) {
            return activeTrackedRun.runLogPath;
        }
        return this._scenarioExecutionStates.get(scenarioKey)?.runLogPath?.trim();
    }

    private getSelectedRunStatusForScenario(scenarioKey: ScenarioRuntimeKey): 'idle' | 'running' | 'passed' | 'failed' {
        const activeTrackedRun = this.getActiveTrackedRunForScenario(scenarioKey);
        if (activeTrackedRun) {
            return activeTrackedRun.status;
        }
        return this._scenarioExecutionStates.get(scenarioKey)?.status || 'idle';
    }

    private stopLiveRunLogWatcher(
        scenarioKey: ScenarioRuntimeKey,
        options?: {
            appendMessage?: string;
            disposeChannel?: boolean;
        }
    ): void {
        const watcher = this._liveRunLogWatchers.get(scenarioKey);
        if (!watcher) {
            return;
        }

        clearInterval(watcher.timer);
        this._liveRunLogWatchers.delete(scenarioKey);

        if (watcher.pendingTail) {
            watcher.outputChannel.appendLine(watcher.pendingTail);
            watcher.pendingTail = '';
        }

        if (options?.appendMessage) {
            this.outputInfo(watcher.outputChannel, options.appendMessage);
        }
        if (options?.disposeChannel) {
            watcher.outputChannel.dispose();
        }
    }

    private disposeAllLiveRunLogWatchers(): void {
        for (const scenarioKey of Array.from(this._liveRunLogWatchers.keys())) {
            this.stopLiveRunLogWatcher(scenarioKey, { disposeChannel: true });
        }
    }

    private async pollLiveRunLogWatcher(scenarioKey: ScenarioRuntimeKey): Promise<void> {
        const watcher = this._liveRunLogWatchers.get(scenarioKey);
        if (!watcher || watcher.isPolling) {
            return;
        }
        watcher.isPolling = true;

        try {
            const selectedRunLogPath = this.getSelectedRunLogPathForScenario(scenarioKey)?.trim();
            const isRunning = this.getSelectedRunStatusForScenario(scenarioKey) === 'running';
            if (selectedRunLogPath) {
                const selectedKey = this.getRunLogTrackingKey(selectedRunLogPath);
                const watcherKey = this.getRunLogTrackingKey(watcher.runLogPath);
                if (selectedKey !== watcherKey) {
                    this.stopLiveRunLogWatcher(scenarioKey, {
                        appendMessage: this.t('Live run log watcher stopped for "{0}".', watcher.scenarioName)
                    });
                    return;
                }
            }

            const tail = await readFileTail(watcher.runLogPath, watcher.lastLength);
            if (this._liveRunLogWatchers.get(scenarioKey) !== watcher) {
                return;
            }
            if (!tail) {
                if (!watcher.missingFileNotified) {
                    watcher.missingFileNotified = true;
                    this.outputInfo(
                        watcher.outputChannel,
                        this.t('Waiting for run log file to appear: {0}', watcher.runLogPath)
                    );
                }

                if (!isRunning) {
                    this.stopLiveRunLogWatcher(scenarioKey, {
                        appendMessage: this.t('Live run log watcher stopped for "{0}".', watcher.scenarioName)
                    });
                }
                return;
            }

            watcher.missingFileNotified = false;
            if (tail.wasTruncated) {
                watcher.pendingTail = '';
            }

            if (tail.content.byteLength > 0) {
                const chunk = tail.content.toString('utf8');
                const chunkWithPendingTail = watcher.pendingTail + chunk;
                const endsWithNewline = /\r?\n$/.test(chunkWithPendingTail);
                const lines = chunkWithPendingTail.split(/\r\n|\r|\n/);

                watcher.pendingTail = endsWithNewline ? '' : (lines.pop() || '');
                if (endsWithNewline && lines.length > 0 && lines[lines.length - 1] === '') {
                    lines.pop();
                }
                for (const line of lines) {
                    watcher.outputChannel.appendLine(line);
                }
            }
            watcher.lastLength = tail.currentLength;

            if (!isRunning) {
                this.stopLiveRunLogWatcher(scenarioKey, {
                    appendMessage: this.t('Live run log watcher stopped for "{0}".', watcher.scenarioName)
                });
            }
        } catch (error: any) {
            this.outputAdvanced(
                watcher.outputChannel,
                this.t('Live run log polling failed for "{0}": {1}', watcher.scenarioName, error?.message || String(error))
            );
        } finally {
            watcher.isPolling = false;
        }
    }

    private async openLiveRunLog(scenarioName: string, scenarioKey?: ScenarioRuntimeKey): Promise<void> {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!runtimeKey) {
            return;
        }
        const runStatus = this.getSelectedRunStatusForScenario(runtimeKey);
        if (runStatus !== 'running') {
            kotUi.showInformationMessage(
                this.t('Scenario "{0}" is not running. Live log is unavailable.', scenarioName)
            );
            return;
        }

        const runLogPath = this.getSelectedRunLogPathForScenario(runtimeKey)?.trim();
        if (!runLogPath) {
            kotUi.showWarningMessage(
                this.t('Run log path is not available for scenario "{0}".', scenarioName)
            );
            return;
        }

        const existingWatcher = this._liveRunLogWatchers.get(runtimeKey);
        if (existingWatcher) {
            const existingKey = this.getRunLogTrackingKey(existingWatcher.runLogPath);
            const requestedKey = this.getRunLogTrackingKey(runLogPath);
            if (existingKey !== requestedKey) {
                this.stopLiveRunLogWatcher(runtimeKey, { disposeChannel: true });
            } else {
                existingWatcher.outputChannel.show(true);
                return;
            }
        }

        const outputChannel = vscode.window.createOutputChannel(
            this.t('KOT Live Log: {0}', scenarioName)
        );
        this.outputInfo(outputChannel, this.t('Live run log watcher started for "{0}".', scenarioName));
        this.outputInfo(outputChannel, this.t('Run log file: {0}', runLogPath));

        let watcher: LiveRunLogWatcherState;
        watcher = {
            scenarioKey: runtimeKey,
            scenarioName,
            runLogPath,
            outputChannel,
            timer: setInterval(
                () => void this.pollLiveRunLogWatcher(watcher.scenarioKey),
                this.getLiveRunLogRefreshIntervalMs()
            ),
            lastLength: 0,
            pendingTail: '',
            missingFileNotified: false,
            isPolling: false
        };
        this._liveRunLogWatchers.set(runtimeKey, watcher);

        void this.pollLiveRunLogWatcher(runtimeKey);
        outputChannel.show(true);
    }

    private getFavoriteSortMode(): 'name' | 'code' {
        const mode = this._context.workspaceState
            .get<string>(PhaseSwitcherProvider.favoritesSortModeCacheKey, 'code')
            ?.trim()
            .toLowerCase();
        return mode === 'name' ? 'name' : 'code';
    }

    private getFavoriteEntries(): FavoriteScenarioEntry[] {
        const raw = this._context.workspaceState.get<FavoriteScenarioEntry[]>(
            PhaseSwitcherProvider.favoritesCacheKey,
            []
        );
        if (!Array.isArray(raw)) {
            return [];
        }

        const deduplicated = new Map<string, FavoriteScenarioEntry>();
        for (const entry of raw) {
            if (!entry || typeof entry !== 'object') {
                continue;
            }
            const uri = typeof entry.uri === 'string' ? entry.uri.trim() : '';
            const name = typeof entry.name === 'string' ? entry.name.trim() : '';
            if (!uri || !name) {
                continue;
            }
            const scenarioCode = typeof entry.scenarioCode === 'string'
                ? entry.scenarioCode.trim()
                : '';
            deduplicated.set(uri, {
                uri,
                name,
                scenarioCode: scenarioCode || undefined
            });
        }

        return Array.from(deduplicated.values());
    }

    private async saveFavoriteEntries(entries: FavoriteScenarioEntry[]): Promise<void> {
        const deduplicated = new Map<string, FavoriteScenarioEntry>();
        for (const entry of entries) {
            const uri = (entry.uri || '').trim();
            const name = (entry.name || '').trim();
            if (!uri || !name) {
                continue;
            }
            deduplicated.set(uri, {
                uri,
                name,
                scenarioCode: entry.scenarioCode?.trim() || undefined
            });
        }

        await this._context.workspaceState.update(
            PhaseSwitcherProvider.favoritesCacheKey,
            Array.from(deduplicated.values())
        );
        this._onDidChangeFavoriteScenarios.fire();
    }

    private findScenarioByUriInCache(uri: vscode.Uri): TestInfo | undefined {
        return this.getScenarioCatalog()?.byUri.get(uri.toString());
    }

    private collectMainScenarioTestConfigUris(scenarioDirectory: string): vscode.Uri[] {
        const testDirectory = path.join(scenarioDirectory, 'test');
        if (!fs.existsSync(testDirectory) || !fs.statSync(testDirectory).isDirectory()) {
            return [];
        }

        const result: vscode.Uri[] = [];
        for (const entry of fs.readdirSync(testDirectory, { withFileTypes: true })) {
            if (!entry.isFile() || !/\.yaml$/i.test(entry.name)) {
                continue;
            }
            result.push(vscode.Uri.file(path.join(testDirectory, entry.name)));
        }
        return result;
    }

    private resolveMainScenarioTestConfigUri(scenarioInfo: TestInfo): vscode.Uri | null {
        const scenarioDirectory = path.dirname(scenarioInfo.yamlFileUri.fsPath);
        const testConfigUris = this.collectMainScenarioTestConfigUris(scenarioDirectory);
        if (testConfigUris.length === 0) {
            return null;
        }

        const lowerScenarioName = (scenarioInfo.name || '').trim().toLowerCase();
        const exactMatch = testConfigUris.find(uri => {
            const base = path.basename(uri.fsPath).toLowerCase();
            return base === `${lowerScenarioName}.yaml`;
        });

        return exactMatch || (testConfigUris.length === 1 ? testConfigUris[0] : null);
    }

    private cleanupDeletedScenarioRuntimeState(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): void {
        const trimmedScenarioName = scenarioName.trim();
        if (!trimmedScenarioName) {
            return;
        }

        const catalog = this.getScenarioCatalog();
        const artifactKey = scenarioKey
            || (catalog ? resolveUniqueRuntimeKeyByName(catalog, trimmedScenarioName) : null);
        if (artifactKey) {
            this.disposeScenarioRuntimeKey(artifactKey);
        }
    }

    private async removeFavoriteEntriesUnderDirectory(directoryUri: vscode.Uri): Promise<void> {
        const directoryPath = path.resolve(directoryUri.fsPath);
        const prefix = `${directoryPath}${path.sep}`;
        const favorites = this.getFavoriteEntries();
        const nextFavorites = favorites.filter(entry => {
            if (!entry?.uri) {
                return false;
            }
            try {
                const favoriteUri = vscode.Uri.parse(entry.uri);
                if (favoriteUri.scheme !== 'file') {
                    return true;
                }
                const favoritePath = path.resolve(favoriteUri.fsPath);
                return favoritePath !== directoryPath && !favoritePath.startsWith(prefix);
            } catch {
                return true;
            }
        });

        if (nextFavorites.length === favorites.length) {
            return;
        }

        await this.saveFavoriteEntries(nextFavorites);
        await this.refreshActiveScenarioFavoriteContext();
    }

    private buildFavoriteEntryFromTestInfo(testInfo: TestInfo): FavoriteScenarioEntry {
        return {
            uri: testInfo.yamlFileUri.toString(),
            name: testInfo.name,
            scenarioCode: testInfo.scenarioCode
        };
    }

    private doesFavoriteEntryMatchUri(entry: FavoriteScenarioEntry, targetUri: vscode.Uri): boolean {
        if (!entry?.uri) {
            return false;
        }
        try {
            return this.areUrisEqual(vscode.Uri.parse(entry.uri), targetUri);
        } catch {
            return entry.uri === targetUri.toString();
        }
    }

    private findFavoriteEntryIndexByUri(entries: FavoriteScenarioEntry[], targetUri: vscode.Uri): number {
        return entries.findIndex(entry => this.doesFavoriteEntryMatchUri(entry, targetUri));
    }

    private async buildFavoriteEntryFromScenarioUri(uri: vscode.Uri): Promise<FavoriteScenarioEntry | null> {
        if (uri.scheme !== 'file' || !fs.existsSync(uri.fsPath)) {
            return null;
        }

        try {
            const rawContent = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
            const nameMatch = rawContent.match(/^\s*Имя:\s*"(.+?)"\s*$/m);
            const codeMatch = rawContent.match(/^\s*Код:\s*"(.+?)"\s*$/m);
            const parsedName = (nameMatch?.[1] || '').trim();
            const parsedCode = (codeMatch?.[1] || '').trim();

            const fallbackName = path.basename(path.dirname(uri.fsPath)) || path.basename(uri.fsPath);
            const finalName = parsedName || fallbackName;
            if (!finalName) {
                return null;
            }

            return {
                uri: uri.toString(),
                name: finalName,
                scenarioCode: parsedCode || undefined
            };
        } catch {
            return null;
        }
    }

    private escapeSnippetDefaultValue(value: string): string {
        return value
            .replace(/\\/g, '\\\\')
            .replace(/\$/g, '\\$')
            .replace(/\}/g, '\\}');
    }

    private resolveDropInsertIndent(
        document: vscode.TextDocument,
        position: vscode.Position
    ): { baseIndent: string; firstLinePrefix: string } {
        const defaultIndent = '    ';
        const currentLineText = document.lineAt(position.line).text;
        const currentLineLeadingIndent = currentLineText.match(/^\s*/)?.[0] ?? '';
        const cursorCharacter = Math.max(0, Math.min(position.character, currentLineText.length));
        const beforeCursorText = currentLineText.slice(0, cursorCharacter);
        const lineHasContent = currentLineText.trim().length > 0;

        if (lineHasContent) {
            return {
                baseIndent: currentLineLeadingIndent,
                firstLinePrefix: ''
            };
        }

        if (/^\s+$/.test(beforeCursorText)) {
            return {
                baseIndent: beforeCursorText,
                firstLinePrefix: ''
            };
        }

        for (let line = position.line - 1; line >= 0; line--) {
            const text = document.lineAt(line).text;
            if (text.trim().length === 0) {
                continue;
            }

            const indent = text.match(/^\s*/)?.[0] ?? '';
            return {
                baseIndent: indent,
                firstLinePrefix: indent
            };
        }

        return {
            baseIndent: defaultIndent,
            firstLinePrefix: defaultIndent
        };
    }

    public async buildNestedScenarioCallInsertTextForUri(
        target: vscode.Uri | string,
        document: vscode.TextDocument,
        position: vscode.Position
    ): Promise<string | vscode.SnippetString | null> {
        let scenarioUri: vscode.Uri;
        try {
            scenarioUri = typeof target === 'string' ? vscode.Uri.parse(target) : target;
        } catch {
            return null;
        }

        if (!scenarioUri || scenarioUri.scheme !== 'file') {
            return null;
        }

        await this.ensureFreshScenarioCatalog();

        let scenarioInfo = this.findScenarioByUriInCache(scenarioUri);
        if (!scenarioInfo) {
            try {
                const scenarioDocument = await vscode.workspace.openTextDocument(scenarioUri);
                scenarioInfo = this.buildTestInfoFromDocument(scenarioDocument) || undefined;
            } catch {
                // ignore
            }
        }

        if (!scenarioInfo?.name) {
            return null;
        }

        const { baseIndent, firstLinePrefix } = this.resolveDropInsertIndent(document, position);
        const language = getScenarioLanguageForDocument(document);
        const scenarioCallKeyword = getScenarioCallKeyword(language);
        const params = (scenarioInfo.parameters || [])
            .map(param => param.trim())
            .filter(param => !!param && (scenarioInfo.parameterTypes?.[param] === 'table'
                || !/[\r\n]/u.test(scenarioInfo.parameterDefaults?.[param] ?? '')));

        if (params.length === 0) {
            return `${firstLinePrefix}${scenarioCallKeyword} ${scenarioInfo.name}`;
        }

        const maxParamLength = params.reduce((max, param) => Math.max(max, param.length), 0);
        const paramIndent = firstLinePrefix.length > 0 ? `${baseIndent}    ` : '    ';
        const defaults = scenarioInfo.parameterDefaults || {};
        let snippetText = `${firstLinePrefix}${scenarioCallKeyword} ${scenarioInfo.name}`;

        params.forEach((paramName, index) => {
            const alignedName = paramName.padEnd(maxParamLength, ' ');
            const defaultValue = (typeof defaults[paramName] === 'string' && defaults[paramName].length > 0)
                ? defaults[paramName]
                : `"${paramName}"`;
            const table = scenarioInfo.parameterTypes?.[paramName] === 'table';
            const rendered = table ? defaultValue.trimEnd().split(/\r\n|\r|\n/u)
                .map(row => `${paramIndent}    ${row}`).join('\n') : defaultValue;
            snippetText += `\n${paramIndent}${alignedName} =${table ? '\n' : ' '}\${${index + 1}:${this.escapeSnippetDefaultValue(rendered)}}`;
        });

        return new vscode.SnippetString(snippetText);
    }

    private sortFavoriteEntries(entries: FavoriteScenarioEntry[]): FavoriteScenarioEntry[] {
        const mode = this.getFavoriteSortMode();
        const sorted = [...entries];
        if (mode === 'name') {
            sorted.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: 'base' }));
            return sorted;
        }

        sorted.sort((left, right) => {
            const leftCode = (left.scenarioCode || '').trim();
            const rightCode = (right.scenarioCode || '').trim();
            const hasLeftCode = leftCode.length > 0;
            const hasRightCode = rightCode.length > 0;
            if (hasLeftCode && hasRightCode) {
                const byCode = leftCode.localeCompare(rightCode, undefined, { sensitivity: 'base' });
                if (byCode !== 0) {
                    return byCode;
                }
                return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
            }
            if (hasLeftCode) {
                return -1;
            }
            if (hasRightCode) {
                return 1;
            }
            return left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
        });
        return sorted;
    }

    private async refreshActiveScenarioFavoriteContext(): Promise<void> {
        const activeDocument = vscode.window.activeTextEditor?.document;
        const isInFavorites = !!(
            activeDocument &&
            isScenarioYamlFile(activeDocument) &&
            this.isScenarioUriInFavorites(activeDocument.uri)
        );
        await vscode.commands.executeCommand('setContext', 'kotTestToolkit.activeScenarioInFavorites', isInFavorites);
    }

    private async synchronizeFavoriteEntriesWithCache(options?: { skipEnsureFreshCache?: boolean }): Promise<FavoriteScenarioEntry[]> {
        const existing = this.getFavoriteEntries();
        if (existing.length === 0) {
            return [];
        }

        if (!options?.skipEnsureFreshCache) {
            await this.ensureFreshScenarioCatalog();
        }
        let changed = false;
        const nextEntries: FavoriteScenarioEntry[] = [];
        const seen = new Set<string>();

        for (const entry of existing) {
            if (seen.has(entry.uri)) {
                changed = true;
                continue;
            }
            seen.add(entry.uri);

            let parsedUri: vscode.Uri;
            try {
                parsedUri = vscode.Uri.parse(entry.uri);
            } catch {
                changed = true;
                continue;
            }

            if (parsedUri.scheme !== 'file' || !fs.existsSync(parsedUri.fsPath)) {
                changed = true;
                continue;
            }

            const scenarioInfo = this.findScenarioByUriInCache(parsedUri);
            if (!scenarioInfo) {
                nextEntries.push(entry);
                continue;
            }

            const syncedEntry = this.buildFavoriteEntryFromTestInfo(scenarioInfo);
            if (
                syncedEntry.name !== entry.name
                || (syncedEntry.scenarioCode || '') !== (entry.scenarioCode || '')
            ) {
                changed = true;
            }
            nextEntries.push(syncedEntry);
        }

        if (changed) {
            await this.saveFavoriteEntries(nextEntries);
        }

        return this.sortFavoriteEntries(nextEntries);
    }

    public async addScenarioToFavoritesByUri(
        target: vscode.Uri | string,
        options?: {
            silent?: boolean;
        }
    ): Promise<boolean> {
        let uri: vscode.Uri;
        try {
            uri = typeof target === 'string' ? vscode.Uri.parse(target) : target;
        } catch {
            if (!options?.silent) {
                kotUi.showWarningMessage(this.t('Could not parse scenario URI for favorites.'));
            }
            return false;
        }
        if (!uri || uri.scheme !== 'file' || !this.shouldTrackUriForCache(uri)) {
            if (!options?.silent) {
                kotUi.showWarningMessage(this.t('Only scenario files can be added to favorites.'));
            }
            return false;
        }

        await this.ensureFreshScenarioCatalog();
        const scenarioInfo = this.findScenarioByUriInCache(uri);
        const nextEntry = scenarioInfo
            ? this.buildFavoriteEntryFromTestInfo(scenarioInfo)
            : await this.buildFavoriteEntryFromScenarioUri(uri);
        if (!nextEntry) {
            if (!options?.silent) {
                kotUi.showWarningMessage(this.t('Scenario file is not indexed yet. Refresh cache and try again.'));
            }
            return false;
        }
        const favorites = this.getFavoriteEntries();
        const existingIndex = this.findFavoriteEntryIndexByUri(favorites, uri);
        let changed = false;

        if (existingIndex === -1) {
            favorites.push(nextEntry);
            changed = true;
        } else {
            const existing = favorites[existingIndex];
            if (existing.name !== nextEntry.name || (existing.scenarioCode || '') !== (nextEntry.scenarioCode || '')) {
                favorites[existingIndex] = nextEntry;
                changed = true;
            }
        }

        if (changed) {
            await this.saveFavoriteEntries(favorites);
            await this.refreshActiveScenarioFavoriteContext();
        }

        if (!options?.silent) {
            kotUi.showInformationMessage(
                this.t('Scenario "{0}" was added to favorites.', nextEntry.name)
            );
        }
        return true;
    }

    public isScenarioUriInFavorites(uri: vscode.Uri): boolean {
        if (!uri || uri.scheme !== 'file') {
            return false;
        }
        return this.findFavoriteEntryIndexByUri(this.getFavoriteEntries(), uri) !== -1;
    }

    private async removeScenarioFromFavoritesByUri(
        target: vscode.Uri | string,
        options?: {
            silent?: boolean;
            showUndo?: boolean;
        }
    ): Promise<boolean> {
        let uri: vscode.Uri;
        try {
            uri = typeof target === 'string' ? vscode.Uri.parse(target) : target;
        } catch {
            return false;
        }

        const favorites = this.getFavoriteEntries();
        const existingIndex = this.findFavoriteEntryIndexByUri(favorites, uri);
        if (existingIndex === -1) {
            return false;
        }

        const removed = favorites[existingIndex];
        favorites.splice(existingIndex, 1);
        await this.saveFavoriteEntries(favorites);
        await this.refreshActiveScenarioFavoriteContext();
        if (!options?.silent) {
            if (options?.showUndo === false) {
                void kotUi.showInformationMessage(
                    this.t('Scenario "{0}" was removed from favorites.', removed.name)
                );
            } else {
                void this.showFavoriteRemovedWithUndoNotification(removed);
            }
        }
        return true;
    }

    private async restoreFavoriteEntry(entry: FavoriteScenarioEntry): Promise<void> {
        const favorites = this.getFavoriteEntries();
        let existingIndex = -1;
        try {
            const uri = vscode.Uri.parse(entry.uri);
            existingIndex = this.findFavoriteEntryIndexByUri(favorites, uri);
        } catch {
            existingIndex = favorites.findIndex(current => current.uri === entry.uri);
        }

        if (existingIndex === -1) {
            favorites.push(entry);
        } else {
            favorites[existingIndex] = entry;
        }

        await this.saveFavoriteEntries(favorites);
        await this.refreshActiveScenarioFavoriteContext();
    }

    private async showFavoriteRemovedWithUndoNotification(removed: FavoriteScenarioEntry): Promise<void> {
        const undoLabel = this.t('Undo');
        const selectedAction = await kotUi.showInformationMessage(
            this.t('Scenario "{0}" was removed from favorites.', removed.name),
            undoLabel
        );

        if (selectedAction === undoLabel) {
            await this.restoreFavoriteEntry(removed);
            void kotUi.showInformationMessage(
                this.t('Scenario "{0}" was restored to favorites.', removed.name)
            );
        }
    }

    public async addActiveScenarioToFavorites(): Promise<void> {
        const activeDocument = vscode.window.activeTextEditor?.document;
        if (!activeDocument || !isScenarioYamlFile(activeDocument)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to manage favorites.'));
            return;
        }

        const added = await this.addScenarioToFavoritesByUri(activeDocument.uri);
        if (!added) {
            kotUi.showWarningMessage(this.t('Scenario file is not indexed yet. Refresh cache and try again.'));
        }
    }

    public async removeActiveScenarioFromFavorites(): Promise<void> {
        const activeDocument = vscode.window.activeTextEditor?.document;
        if (!activeDocument || !isScenarioYamlFile(activeDocument)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to manage favorites.'));
            return;
        }

        const removed = await this.removeScenarioFromFavoritesByUri(activeDocument.uri);
        if (!removed) {
            kotUi.showInformationMessage(this.t('Scenario is not in favorites.'));
        }
    }

    public async toggleFavoriteForActiveScenario(): Promise<void> {
        const activeDocument = vscode.window.activeTextEditor?.document;
        if (!activeDocument || !isScenarioYamlFile(activeDocument)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to manage favorites.'));
            return;
        }

        const targetUri = activeDocument.uri;
        const favorites = this.getFavoriteEntries();
        const existingIndex = this.findFavoriteEntryIndexByUri(favorites, targetUri);

        if (existingIndex !== -1) {
            await this.removeScenarioFromFavoritesByUri(targetUri);
            return;
        }

        await this.addScenarioToFavoritesByUri(targetUri);
    }

    public async showFavoriteScenariosPicker(): Promise<void> {
        const favorites = await this.synchronizeFavoriteEntriesWithCache();
        if (favorites.length === 0) {
            kotUi.showInformationMessage(this.t('No favorite scenarios yet.'));
            return;
        }

        const removeButton: vscode.QuickInputButton = {
            iconPath: new vscode.ThemeIcon('close'),
            tooltip: this.t('Remove from favorites')
        };

        const makeItems = (entries: FavoriteScenarioEntry[]): FavoriteQuickPickItem[] => entries.map(entry => {
            let relativePath = entry.uri;
            try {
                relativePath = vscode.workspace.asRelativePath(vscode.Uri.parse(entry.uri), false);
            } catch {
                // keep raw uri
            }
            return {
                label: entry.scenarioCode
                    ? `${entry.name} - ${entry.scenarioCode}`
                    : entry.name,
                description: entry.scenarioCode || this.t('No code'),
                detail: relativePath,
                buttons: [removeButton],
                favorite: entry
            };
        });

        let currentEntries = [...favorites];
        const quickPick = vscode.window.createQuickPick<FavoriteQuickPickItem>();
        quickPick.title = this.t('Favorite scenarios');
        quickPick.placeholder = this.t('Select a scenario to open or remove it from favorites.');
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;
        quickPick.items = makeItems(currentEntries);

        quickPick.onDidTriggerItemButton(async event => {
            const targetUri = event.item.favorite.uri;
            await this.removeScenarioFromFavoritesByUri(targetUri);
            currentEntries = this.getFavoriteEntries();
            quickPick.items = makeItems(currentEntries);
            if (currentEntries.length === 0) {
                quickPick.hide();
                kotUi.showInformationMessage(this.t('No favorite scenarios yet.'));
            }
        });

        quickPick.onDidAccept(async () => {
            const selection = quickPick.selectedItems[0];
            if (!selection) {
                return;
            }

            quickPick.hide();
            try {
                const uri = vscode.Uri.parse(selection.favorite.uri);
                const document = await vscode.workspace.openTextDocument(uri);
                await vscode.window.showTextDocument(document, { preview: false });
            } catch (error: any) {
                kotUi.showErrorMessage(
                    this.t('Failed to open favorite scenario file: {0}', error?.message || String(error))
                );
            }
        });

        quickPick.onDidHide(() => {
            quickPick.dispose();
        });

        quickPick.show();
    }

    public async changeNestedScenarioCodeForActiveEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            kotUi.showWarningMessage(this.t('No active editor.'));
            return;
        }

        const document = editor.document;
        if (!isScenarioYamlFile(document)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to change nested scenario code.'));
            return;
        }

        const catalog = await this.ensureFreshScenarioCatalog();
        if (catalog.all.length === 0) {
            kotUi.showWarningMessage(this.t('No scenarios found in cache.'));
            return;
        }

        const scenarioInfo = this.findScenarioByUriInCache(document.uri);
        if (!scenarioInfo) {
            kotUi.showWarningMessage(this.t('Scenario for active file was not found in cache.'));
            return;
        }

        if (this.isMainScenario(scenarioInfo)) {
            kotUi.showWarningMessage(this.t('Changing code from editor is available for nested scenarios only.'));
            return;
        }

        if (document.isDirty) {
            kotUi.showWarningMessage(
                this.t('Save modified scenario file before changing nested scenario code for "{0}".', scenarioInfo.name)
            );
            return;
        }

        const currentCode = (scenarioInfo.scenarioCode || '').trim();
        if (!currentCode) {
            kotUi.showWarningMessage(this.t('Scenario "{0}" has no code in ДанныеСценария.', scenarioInfo.name));
            return;
        }

        const currentCodeLower = currentCode.toLowerCase();
        const knownLowerCodes = new Set<string>(
            catalog.all
                .map(item => (item.scenarioCode || '').trim().toLowerCase())
                .filter(code => code.length > 0 && code !== currentCodeLower)
        );

        const newCodeRaw = await kotUi.showInputBox({
            title: this.t('Change nested scenario code'),
            prompt: this.t('Enter scenario numeric code (digits only)'),
            value: currentCode,
            ignoreFocusOut: true,
            validateInput: value => {
                const candidate = value.trim();
                if (!candidate) {
                    return this.t('Code cannot be empty');
                }
                if (!/^\d+$/.test(candidate)) {
                    return this.t('Code must contain digits only');
                }
                if (candidate.toLowerCase() !== currentCodeLower && knownLowerCodes.has(candidate.toLowerCase())) {
                    return this.t('Scenario code "{0}" already exists.', candidate);
                }
                return null;
            }
        });
        if (!newCodeRaw) {
            return;
        }

        const newCode = newCodeRaw.trim();
        if (newCode === currentCode) {
            return;
        }

        const scenarioYamlUriBeforeRename = scenarioInfo.yamlFileUri;
        const scenarioDirectoryPath = path.dirname(scenarioYamlUriBeforeRename.fsPath);
        const parentDirectoryPath = path.dirname(scenarioDirectoryPath);
        const targetScenarioDirectoryPath = path.join(parentDirectoryPath, newCode);

        const scenarioDirectoryUri = vscode.Uri.file(scenarioDirectoryPath);
        const targetScenarioDirectoryUri = vscode.Uri.file(targetScenarioDirectoryPath);

        if (
            !this.areUrisEqual(scenarioDirectoryUri, targetScenarioDirectoryUri) &&
            fs.existsSync(targetScenarioDirectoryPath)
        ) {
            kotUi.showWarningMessage(
                this.t('Rename target already exists: {0}', targetScenarioDirectoryPath)
            );
            return;
        }

        let rawScenarioContent: string;
        let updatedScenarioContent: ReturnType<typeof updateScenarioDisplayNameInScenarioContent>;
        try {
            rawScenarioContent = Buffer.from(
                await vscode.workspace.fs.readFile(scenarioYamlUriBeforeRename)
            ).toString('utf8');
            updatedScenarioContent = updateScenarioDisplayNameInScenarioContent(
                rawScenarioContent,
                scenarioInfo.name,
                newCode
            );
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to change nested scenario code for "{0}": {1}', scenarioInfo.name, error?.message || String(error))
            );
            return;
        }
        if (!updatedScenarioContent.changed) {
            kotUi.showWarningMessage(this.t('No files were updated for scenario "{0}".', scenarioInfo.name));
            return;
        }

        let scenarioYamlUriAfterRename = scenarioYamlUriBeforeRename;
        let scenarioDirectoryRenamed = false;
        let changedFiles = 0;

        try {
            if (!this.areUrisEqual(scenarioDirectoryUri, targetScenarioDirectoryUri)) {
                await vscode.workspace.fs.rename(scenarioDirectoryUri, targetScenarioDirectoryUri, { overwrite: false });
                scenarioDirectoryRenamed = true;
                changedFiles++;
                scenarioYamlUriAfterRename = vscode.Uri.file(
                    path.join(targetScenarioDirectoryPath, path.basename(scenarioYamlUriBeforeRename.fsPath))
                );
            }

            changedFiles += await applyPreparedFileWrites([{
                key: scenarioYamlUriAfterRename,
                before: rawScenarioContent,
                after: updatedScenarioContent.content
            }], async (uri, content) => {
                await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
            });
        } catch (error: any) {
            if (scenarioDirectoryRenamed) {
                try {
                    await vscode.workspace.fs.rename(targetScenarioDirectoryUri, scenarioDirectoryUri, { overwrite: false });
                    scenarioYamlUriAfterRename = scenarioYamlUriBeforeRename;
                    changedFiles = Math.max(0, changedFiles - 1);
                } catch (rollbackError) {
                    console.error('[PhaseSwitcherProvider] Failed to rollback nested scenario directory rename:', rollbackError);
                }
            }
            kotUi.showErrorMessage(
                this.t('Failed to change nested scenario code for "{0}": {1}', scenarioInfo.name, error?.message || String(error))
            );
            return;
        }

        const favorites = this.getFavoriteEntries();
        let favoritesChanged = false;
        for (let index = 0; index < favorites.length; index++) {
            if (!this.doesFavoriteEntryMatchUri(favorites[index], scenarioYamlUriBeforeRename)) {
                continue;
            }
            favorites[index] = {
                ...favorites[index],
                uri: scenarioYamlUriAfterRename.toString(),
                scenarioCode: newCode
            };
            favoritesChanged = true;
        }
        if (favoritesChanged) {
            await this.saveFavoriteEntries(favorites);
        }

        this.markBuiltArtifactsAsStale([scenarioInfo.name]);
        this.sendRunArtifactsStateToWebview();
        await this.refreshTestCacheFromDisk('changeNestedScenarioCode');
        if (this._view?.visible) {
            await this._sendInitialState(this._view.webview);
        }

        try {
            const updatedDocument = await vscode.workspace.openTextDocument(scenarioYamlUriAfterRename);
            await vscode.window.showTextDocument(updatedDocument, { preview: false });
        } catch (openError) {
            console.warn('[PhaseSwitcherProvider] Failed to open nested scenario after code change:', openError);
        }
        this.handleActiveEditorChanged(vscode.window.activeTextEditor);
        this.sendRelationshipStateToWebview();

        kotUi.showInformationMessage(
            this.t(
                'Nested scenario "{0}" code was changed from "{1}" to "{2}". Updated files: {3}.',
                scenarioInfo.name,
                currentCode,
                newCode,
                String(changedFiles)
            )
        );
    }

    public async changeNestedScenarioNameForActiveEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            kotUi.showWarningMessage(this.t('No active editor.'));
            return;
        }

        const document = editor.document;
        if (!isScenarioYamlFile(document)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to change nested scenario name.'));
            return;
        }

        const catalog = await this.ensureFreshScenarioCatalog();
        const scenarioInfo = catalog.byUri.get(document.uri.toString());
        if (!scenarioInfo) {
            kotUi.showWarningMessage(this.t('Scenario for active file was not found in cache.'));
            return;
        }
        await this.changeNestedScenarioName({ name: scenarioInfo.name, uri: document.uri.toString() });
    }

    private async changeNestedScenarioName(target: ScenarioTarget): Promise<void> {

        const catalog = await this.ensureFreshScenarioCatalog();
        if (catalog.all.length === 0) {
            kotUi.showWarningMessage(this.t('No scenarios found in cache.'));
            return;
        }

        const scenarioInfo = await this.resolveScenarioOperationTarget(target, { requireUnambiguousName: true });
        if (!scenarioInfo) {
            kotUi.showWarningMessage(this.t('Scenario for active file was not found in cache.'));
            return;
        }

        if (this.isMainScenario(scenarioInfo)) {
            kotUi.showWarningMessage(this.t('Changing name from editor is available for nested scenarios only.'));
            return;
        }

        if (vscode.workspace.textDocuments.some(document => document.isDirty && this.areUrisEqual(document.uri, scenarioInfo.yamlFileUri))) {
            kotUi.showWarningMessage(
                this.t('Save modified scenario file before changing nested scenario name for "{0}".', scenarioInfo.name)
            );
            return;
        }

        const currentName = (scenarioInfo.name || '').trim();
        if (!currentName) {
            kotUi.showWarningMessage(this.t('Scenario "{0}" has no name in ДанныеСценария.', scenarioInfo.name));
            return;
        }

        const currentLowerName = currentName.toLowerCase();
        const knownLowerNames = new Set<string>(
            Array.from(catalog.byName.keys())
                .map(name => name.trim().toLowerCase())
                .filter(name => name.length > 0 && name !== currentLowerName)
        );

        const newNameRaw = await kotUi.showInputBox({
            title: this.t('Change nested scenario name'),
            prompt: this.t('Enter new nested scenario name'),
            value: currentName,
            ignoreFocusOut: true,
            validateInput: value => {
                const candidate = value.trim();
                if (!candidate) {
                    return this.t('Scenario name cannot be empty.');
                }
                if (candidate.toLowerCase() !== currentLowerName && knownLowerNames.has(candidate.toLowerCase())) {
                    return this.t('Scenario name "{0}" already exists.', candidate);
                }
                return null;
            }
        });
        if (!newNameRaw) {
            return;
        }

        const newName = newNameRaw.trim();
        if (newName === currentName) {
            return;
        }

        const uniqueScenarioUris = new Map<string, vscode.Uri>();
        for (const item of catalog.all) {
            uniqueScenarioUris.set(item.yamlFileUri.toString(), item.yamlFileUri);
        }
        const scenarioUris = Array.from(uniqueScenarioUris.values());
        if (scenarioUris.length === 0) {
            kotUi.showWarningMessage(this.t('No scenarios found in cache.'));
            return;
        }

        const trackedScenarioUriKeys = new Set<string>(scenarioUris.map(uri => uri.toString()));
        const dirtyTrackedDocuments = vscode.workspace.textDocuments.filter(openDoc =>
            openDoc.isDirty && trackedScenarioUriKeys.has(openDoc.uri.toString())
        );
        if (dirtyTrackedDocuments.length > 0) {
            kotUi.showWarningMessage(
                this.t('Save all modified scenario YAML files before changing nested scenario name "{0}".', currentName)
            );
            return;
        }

        let changedFiles = 0;
        let updatedCalls = 0;
        let updatedNestedSectionEntries = 0;
        const affectedScenarioNames = new Set<string>([currentName, newName]);

        try {
            const renameSources: Array<{
                key: vscode.Uri;
                content: string;
                renameSelf: boolean;
            }> = [];
            for (const scenarioUri of scenarioUris) {
                const originalContent = Buffer.from(await vscode.workspace.fs.readFile(scenarioUri)).toString('utf8');
                renameSources.push({
                    key: scenarioUri,
                    content: originalContent,
                    renameSelf: this.areUrisEqual(scenarioUri, scenarioInfo.yamlFileUri)
                });
            }

            const renamePlan = await planNestedScenarioRenameInChunks(renameSources, currentName, newName);
            changedFiles = await applyPreparedFileWrites(
                renamePlan.map(planned => ({
                    key: planned.key,
                    before: planned.before,
                    after: planned.content
                })),
                async (uri, content) => {
                    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
                }
            );
            for (const planned of renamePlan) {
                updatedCalls += planned.updatedCallCount;
                updatedNestedSectionEntries += planned.updatedNestedSectionCount;
                if (!planned.changed) {
                    continue;
                }
                for (const affectedName of this.getScenarioNamesRelatedToUri(planned.key)) {
                    affectedScenarioNames.add(affectedName);
                }
            }
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to change nested scenario name for "{0}": {1}', currentName, error?.message || String(error))
            );
            return;
        }

        if (changedFiles === 0) {
            kotUi.showWarningMessage(this.t('No files were updated for scenario "{0}".', currentName));
            return;
        }

        const favorites = this.getFavoriteEntries();
        let favoritesChanged = false;
        for (let index = 0; index < favorites.length; index++) {
            if (!this.doesFavoriteEntryMatchUri(favorites[index], scenarioInfo.yamlFileUri)) {
                continue;
            }
            favorites[index] = {
                ...favorites[index],
                name: newName
            };
            favoritesChanged = true;
        }
        if (favoritesChanged) {
            await this.saveFavoriteEntries(favorites);
        }

        this.markBuiltArtifactsAsStale(Array.from(affectedScenarioNames));
        this.sendRunArtifactsStateToWebview();
        await this.refreshTestCacheFromDisk('changeNestedScenarioName');
        if (this._view?.visible) {
            await this._sendInitialState(this._view.webview);
        }
        this.handleActiveEditorChanged(vscode.window.activeTextEditor);
        this.sendRelationshipStateToWebview();

        kotUi.showInformationMessage(
            this.t(
                'Nested scenario "{0}" was renamed to "{1}". Updated files: {2}. Calls updated: {3}. Nested sections updated: {4}.',
                currentName,
                newName,
                String(changedFiles),
                String(updatedCalls),
                String(updatedNestedSectionEntries)
            )
        );
    }

    public async renameScenarioTarget(target: ScenarioTarget, value?: string, field: 'name' | 'code' = 'name'): Promise<ScenarioIdentityChangeResult | void> {
        const scenario = await this.resolveScenarioOperationTarget(target);
        if (!scenario) {
            if (value !== undefined) { throw new Error(this.t('The source changed. Refresh the properties and retry the action.')); }
            return;
        }
        if (value !== undefined) {
            if (scenario.kind === 'process') {
                const { changeProcessIdentityFromEditor } = await import('./processEditorCommands.js');
                return changeProcessIdentityFromEditor(this._context, field, scenario.yamlFileUri, value);
            } else { return this.changeScenarioIdentityField(scenario, field, value); }
        } else if (scenario.kind === 'process' || this.isMainScenario(scenario)) {
            await this.renameScenario({ name: scenario.name, uri: scenario.yamlFileUri.toString() });
        } else { await this.changeNestedScenarioName({ name: scenario.name, uri: scenario.yamlFileUri.toString() }); }
    }

    private async changeScenarioIdentityField(scenario: TestInfo, field: 'name' | 'code', rawValue: string): Promise<ScenarioIdentityChangeResult | void> {
        const value = rawValue.trim();
        if (!value || /[\r\n\0]/u.test(value) || field === 'code' && (/[\/\\:*?"<>|]/u.test(value) || ['.', '..'].includes(value) || !this.isMainScenario(scenario) && !/^\d+$/u.test(value))) {
            throw new Error(this.t('Enter a valid single-line name or code. Nested scenario codes contain digits only.'));
        }
        const oldCode = scenario.scenarioCode || '';
        if (value === (field === 'name' ? scenario.name : oldCode)) { return; }
        const catalog = await this.ensureFreshScenarioCatalog();
        if (!scenario.uid || catalog.all.filter(info => info.uid?.toLowerCase() === scenario.uid!.toLowerCase()).length !== 1
            || field === 'name' && catalog.all.filter(info => info.name === scenario.name).length !== 1
            || catalog.all.some(info => info.yamlFileUri.toString() !== scenario.yamlFileUri.toString()
                && (field === 'name' ? info.name : info.scenarioCode || '').trim().toLowerCase() === value.toLowerCase())) {
            throw new Error(this.t('Scenario identity is missing, ambiguous or already used.'));
        }
        const [{ createScenarioPropertiesHost }, { findLinkedScenarioSettings }, { applyScenarioPropertyIdentity }] = await Promise.all([
            import('./scenarioPropertiesPanel.js'), import('./scenarioPropertiesBindings.js'), import('./scenarioPropertyIdentity.js')
        ]);
        const host = createScenarioPropertiesHost({ runAction: async () => undefined });
        const source = await host.readDocument(scenario.yamlFileUri.toString());
        if (source.dirty) { throw new Error(this.t('Save the source before changing identity.')); }
        const sourceDocument = vscode.workspace.textDocuments.find(document => !document.isClosed && document.uri.toString() === source.uri);
        const current = parseScenarioDescriptor(source.text);
        if (current.uid?.toLowerCase() !== scenario.uid.toLowerCase() || current.name !== scenario.name || current.scenarioCode !== scenario.scenarioCode) {
            throw new Error(this.t('The source changed. Refresh the properties and retry the action.'));
        }
        const files = new Map(catalog.all.map(info => [info.yamlFileUri.toString(), info.yamlFileUri]));
        const nativeScriptOwners = new Map<string, string>();
        if (field === 'name') {
            const nativeSources = catalog.all.filter(info => /(?:^|[\\/])meta\.yaml$/u.test(info.yamlFileUri.fsPath));
            for (const info of nativeSources) {
                const paired = await (await import('./spprScenarioFiles.js')).resolveScenarioSourceUris(info.yamlFileUri);
                if (paired?.format === 'native') {
                    files.set(paired.scriptUri.toString(), paired.scriptUri);
                    nativeScriptOwners.set(paired.scriptUri.toString(), paired.metadataUri.toString());
                }
            }
        }
        const linkedSettings: vscode.Uri[] = [];
        for (const settings of findLinkedScenarioSettings(source, await host.listSettings(source))) {
            const uri = vscode.Uri.parse(settings.uri);
            files.set(settings.uri, uri); linkedSettings.push(uri);
        }
        const writes = [];
        for (const uri of files.values()) {
            const before = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
            if (uri.toString() === source.uri && !nativeDocumentTextMatchesFileText(source.text, before)) { throw new Error(this.t('Save the source before changing identity.')); }
            const after = nativeScriptOwners.has(uri.toString())
                ? (await import('./scenarioYamlMutations.js')).updateNestedScenarioNameReferencesInScript(before, scenario.name, value)
                : applyScenarioPropertyIdentity(before, { uid: scenario.uid, oldName: scenario.name, oldCode, field, value });
            if (after !== before) { writes.push({ key: uri, before, after }); }
        }
        const fileChanges = field === 'code' ? await (await import('./scenarioIdentityFiles.js')).prepareScenarioIdentityFileChanges({
            sourceUri: scenario.yamlFileUri, uid: scenario.uid, oldCode, code: value,
            relatedUris: linkedSettings, definitionUris: catalog.all.map(info => info.yamlFileUri),
            protectedDirectories: [...projectLibraryEnvironment().workspaceRoots, ...projectLibraryEnvironment().scanRoots]
        }) : undefined;
        for (const write of writes) {
            if (vscode.workspace.textDocuments.some(document => document.uri.toString() === write.key.toString() && document.isDirty)
                || Buffer.from(await vscode.workspace.fs.readFile(write.key)).toString('utf8') !== write.before) {
                throw new Error(this.t('Save modified related files before changing identity.'));
            }
        }
        if (!sourceDocument || sourceDocument.isClosed || sourceDocument.version !== source.version || sourceDocument.getText() !== source.text) {
            throw new Error(this.t('The source changed. Refresh the properties and retry the action.'));
        }
        if (sourceDocument.isDirty) { throw new Error(this.t('Save the source before changing identity.')); }
        if (fileChanges) { await fileChanges.apply(writes); }
        else { await applyPreparedFileWrites(writes, async (uri, content) => { await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8')); }); }
        const sourceWrite = writes.find(write => write.key.toString() === source.uri);
        const nativeSourceUpdated = () => {
            const openedSource = vscode.workspace.textDocuments.find(document => !document.isClosed && document.uri.toString() === source.uri);
            return !openedSource || !!sourceWrite && !openedSource.isDirty && nativeDocumentTextMatchesFileText(openedSource.getText(), sourceWrite.after);
        };
        if (sourceWrite && !nativeSourceUpdated()) {
            // Disk rename services must acknowledge the refreshed native model,
            // otherwise a second queued field edit can carry the old identity.
            await new Promise<void>((resolve, reject) => {
                const subscription = vscode.workspace.onDidChangeTextDocument(event => {
                    if (event.document.uri.toString() !== source.uri || !nativeSourceUpdated()) { return; }
                    clearTimeout(timeout); subscription.dispose(); resolve();
                });
                const timeout = setTimeout(() => {
                    subscription.dispose();
                    if (!nativeSourceUpdated()) { reject(new Error(this.t('The YAML was updated on disk but its editor has not reloaded. Reopen YAML before editing identity again.'))); }
                    else { resolve(); }
                }, 1000);
            });
        }
        const favorites = this.getFavoriteEntries();
        for (const favorite of favorites) {
            if (this.doesFavoriteEntryMatchUri(favorite, scenario.yamlFileUri)) {
                if (field === 'name') { favorite.name = value; } else { favorite.scenarioCode = value; }
                if (fileChanges) { favorite.uri = fileChanges.result.sourceUri; }
            }
        }
        await this.saveFavoriteEntries(favorites);
        const changedUris = new Set(writes.map(write => write.key.toString()));
        for (const uri of [...changedUris]) {
            const owner = nativeScriptOwners.get(uri); if (owner) { changedUris.add(owner); }
        }
        this.markBuiltArtifactsAsStale([scenario.name, ...(field === 'name' ? [value] : []), ...catalog.all.filter(info => changedUris.has(info.yamlFileUri.toString())).map(info => info.name)]);
        this.sendRunArtifactsStateToWebview();
        await this.refreshTestCacheFromDisk('changeScenarioIdentityField');
        if (this._view?.visible) { await this._sendInitialState(this._view.webview); }
        this.sendRelationshipStateToWebview();
        return fileChanges?.result ?? { sourceUri: source.uri, uriMoves: [] };
    }

    public async renameMainScenarioGroup(target: ScenarioTarget, expectedGroupName: string): Promise<boolean> {
        const scenario = await this.resolveScenarioOperationTarget(target);
        if (!scenario || !this.isMainScenario(scenario) || scenario.tabName?.trim() !== expectedGroupName.trim()) { return false; }
        await this.renameGroup(expectedGroupName);
        return true;
    }

    private async resolveScenarioOperationTarget(
        target: ScenarioTarget,
        options: { requireUnambiguousName?: boolean } = {}
    ): Promise<TestInfo | null> {
        const catalog = await this.ensureFreshScenarioCatalog();
        const resolution = options.requireUnambiguousName
            ? resolveScenarioRenameTarget(catalog, target)
            : resolveScenarioTarget(catalog, target);
        if (resolution.kind === 'unique') {
            return resolution.scenario;
        }

        if (resolution.kind === 'ambiguous') {
            const paths = resolution.scenarios
                .map(item => item.relativePath || item.yamlFileUri.fsPath)
                .join('\n');
            kotUi.showErrorMessage(
                `${this.t('Action cancelled: scenario "{0}" resolves to multiple files:', target.name)}\n${paths}`
            );
            return null;
        }

        kotUi.showWarningMessage(
            this.t('Scenario "{0}" was not found or its file identity is stale.', target.name)
        );
        return null;
    }

    private async resolveScenarioRuntimeOperationTarget(
        target: ScenarioRuntimeTarget
    ): Promise<TestInfo | null> {
        const catalog = await this.ensureFreshScenarioCatalog();
        const resolution = resolveScenarioRuntimeTarget(catalog, target);
        if (resolution.kind === 'unique') {
            return resolution.scenario;
        }

        const displayName = target.name?.trim() || '';
        if (resolution.kind === 'ambiguous') {
            const paths = resolution.scenarios
                .map(item => item.relativePath || item.yamlFileUri.fsPath)
                .join('\n');
            kotUi.showErrorMessage(
                `${this.t('Action cancelled: scenario "{0}" resolves to multiple files:', displayName)}\n${paths}`
            );
            return null;
        }

        kotUi.showWarningMessage(
            this.t('Scenario "{0}" was not found or its file identity is stale.', displayName)
        );
        return null;
    }

    private getScenarioBuildArtifact(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): ScenarioBuildArtifact | undefined {
        const normalizedName = scenarioName.trim();
        if (scenarioKey) {
            const artifact = this.getRuntimeArtifact(scenarioKey);
            return artifact?.scenarioName === normalizedName ? artifact : undefined;
        }

        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return undefined;
        }
        const uniqueKey = resolveUniqueRuntimeKeyByName(catalog, normalizedName);
        return uniqueKey ? this._scenarioBuildArtifacts.get(uniqueKey) : undefined;
    }

    private resolveRuntimeKeyForScenario(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): ScenarioRuntimeKey | null {
        const normalizedName = scenarioName.trim();
        if (scenarioKey) {
            const catalogScenario = this.getScenarioCatalog()?.byUri.get(scenarioKey);
            const artifact = this.getRuntimeArtifact(scenarioKey);
            const actualName = catalogScenario?.name || artifact?.scenarioName;
            return actualName === normalizedName ? scenarioKey : null;
        }
        const catalog = this.getScenarioCatalog();
        return catalog ? resolveUniqueRuntimeKeyByName(catalog, normalizedName) : null;
    }

    private getScenarioNameForRuntimeKey(scenarioKey: ScenarioRuntimeKey): string | null {
        return this.getScenarioCatalog()?.byUri.get(scenarioKey)?.name
            || this.getRuntimeArtifact(scenarioKey)?.scenarioName
            || this._scenarioExecutionStates.get(scenarioKey)?.scenarioName
            || null;
    }

    private getRuntimeArtifact(scenarioKey: ScenarioRuntimeKey): ScenarioBuildArtifact | undefined {
        return this._scenarioBuildArtifacts.get(scenarioKey) || this._standaloneFeatureArtifacts?.get(scenarioKey);
    }

    private getRuntimeArtifacts(): Map<ScenarioRuntimeKey, ScenarioBuildArtifact> {
        return new Map([...this._scenarioBuildArtifacts, ...(this._standaloneFeatureArtifacts ?? [])]);
    }

    private clearCompiledScenarioExecutionStates(): void {
        if (!this._standaloneFeatureArtifacts?.size) {
            this._scenarioExecutionStates.clear();
            this._scenarioLastLaunchContexts.clear();
            this.stopAllFeatureStepTrackers();
            return;
        }
        const runtimeKeys = new Set([
            ...this._scenarioExecutionStates.keys(), ...(this._externalTrackedRunsByScenario?.keys() ?? []),
            ...(this._liveFeatureStepTrackers?.keys() ?? []), ...(this._liveRunLogWatchers?.keys() ?? [])
        ]);
        for (const key of runtimeKeys) {
            if (this._standaloneFeatureArtifacts.has(key)) { continue; }
            this._scenarioExecutionStates.delete(key);
            this.stopFeatureStepTracker(key);
            this.clearFailedFeatureStepHighlight(key);
            this.clearTrackedRunLogWatchersForScenario(key);
            this.stopLiveRunLogWatcher(key, { disposeChannel: true });
        }
        for (const key of this._scenarioLastLaunchContexts.keys()) {
            if (!this._standaloneFeatureArtifacts.has(key)) { this._scenarioLastLaunchContexts.delete(key); }
        }
    }

    public attachStandaloneFeatureService(service: StandaloneFeatureService): void {
        this._standaloneFeatureService = service;
        this._context.subscriptions.push(service.onDidChange(snapshot => {
            this.syncStandaloneFeatureArtifacts(snapshot);
            this.sendRunArtifactsStateToWebview();
        }));
    }

    private syncStandaloneFeatureArtifacts(snapshot: StandaloneFeatureSnapshot): void {
        const next = new Map<ScenarioRuntimeKey, ScenarioBuildArtifact>();
        for (const feature of snapshot.features) {
            const previous = this._standaloneFeatureArtifacts.get(feature.id);
            const sourceUri = vscode.Uri.parse(feature.uri);
            next.set(feature.id, {
                scenarioKey: feature.id,
                scenarioName: feature.name,
                sourceUri,
                featurePath: sourceUri.fsPath,
                jsonPath: feature.jsonPath,
                combinedJsonPath: previous?.jsonPath === feature.jsonPath ? previous?.combinedJsonPath : undefined,
                builtAt: previous?.builtAt ?? 0
            });
        }
        for (const key of this._standaloneFeatureArtifacts.keys()) {
            if (next.has(key)) { continue; }
            this._scenarioExecutionStates.delete(key);
            this._scenarioLastLaunchContexts.delete(key);
            this.clearFailedFeatureStepHighlight(key);
            this.stopFeatureStepTracker(key);
            this.clearTrackedRunLogWatchersForScenario(key);
            this.stopLiveRunLogWatcher(key, { disposeChannel: true });
        }
        this._standaloneFeatureArtifacts = next;
    }

    public getStandaloneFeatureControllerOptions(): StandaloneFeatureControllerOptions {
        const withFeature = (action: (name: string, id: string) => Promise<void>) => async (id: string) => {
            const feature = this._standaloneFeatureService?.find(id);
            if (feature) { await action(feature.name, feature.id); }
        };
        return {
            run: id => this.runStandaloneFeature(id),
            canDeleteFeature: id => !this._isBuildInProgress && !this._preparingStandaloneFeatureRuns.has(id) &&
                !this.isScenarioRunInProgress(this._standaloneFeatureService?.find(id)?.name ?? '', id),
            openLog: withFeature((name, id) => this.openRunScenarioLog(name, id)),
            watchLog: withFeature((name, id) => this.openLiveRunLog(name, id)),
            openRunStep: withFeature((name, id) => this.openScenarioRunStepInFeature(name, id))
        };
    }

    public async runStandaloneFeature(featureId: string): Promise<void> {
        const service = this._standaloneFeatureService;
        if (!service) { return; }
        await service.ensureReady();
        const feature = service.find(featureId);
        if (!feature) { return; }
        featureId = feature.id;
        if (this._preparingStandaloneFeatureRuns.has(featureId) || this.isScenarioRunInProgress(feature.name, featureId)) { return; }
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return;
        }
        this._preparingStandaloneFeatureRuns.add(featureId);
        try {
            let jsonPath = feature.jsonPath;
            if (jsonPath && fs.existsSync(jsonPath)) {
                const chosen = await kotUi.showQuickPick([
                    { label: this.t('Use existing launch JSON'), description: jsonPath, action: 'existing' },
                    { label: this.t('Generate launch JSON from a profile'), action: 'generate' },
                    { label: this.t('Choose another launch JSON'), action: 'select' }
                ], { title: this.t('Launch feature: {0}', feature.title), ignoreFocusOut: true });
                if (!chosen) { return; }
                if (chosen.action === 'generate') { jsonPath = undefined; }
                if (chosen.action === 'select') {
                    const picked = await kotUi.showOpenDialog({
                        canSelectMany: false, filters: { JSON: ['json'] },
                        title: this.t('Choose launch JSON')
                    });
                    if (!picked?.[0]) { return; }
                    jsonPath = picked[0].fsPath;
                }
            }
            if (!jsonPath || !fs.existsSync(jsonPath)) {
                const { generateFeatureJson } = await import('./featureCreator.js');
                const generated = await generateFeatureJson(this._context, vscode.Uri.parse(feature.uri));
                if (!generated) { return; }
                jsonPath = generated.fsPath;
            }
            for (const document of vscode.workspace.textDocuments) {
                if (document.isDirty && document.uri.scheme === 'file' && (
                    this.normalizeFilePathForComparison(document.uri.fsPath) === this.normalizeFilePathForComparison(vscode.Uri.parse(feature.uri).fsPath)
                    || this.normalizeFilePathForComparison(document.uri.fsPath) === this.normalizeFilePathForComparison(jsonPath)
                )) {
                    if (!await document.save()) { return; }
                }
            }
            await service.setLaunchJson(featureId, jsonPath);
            this.syncStandaloneFeatureArtifacts(await service.ensureReady());
            const artifact = this._standaloneFeatureArtifacts.get(featureId);
            if (!artifact) { return; }
            artifact.combinedJsonPath = await this.prepareStandaloneFeatureLaunchJson(artifact);
            await this.runScenarioInVanessa(feature.name, featureId);
        } catch (error) {
            kotUi.showErrorMessage(this.t('Unable to run feature: {0}', error instanceof Error ? error.message : String(error)));
        } finally {
            this._preparingStandaloneFeatureRuns.delete(featureId);
        }
    }

    private async prepareStandaloneFeatureLaunchJson(artifact: ScenarioBuildArtifact): Promise<string> {
        const source = JSON.parse((await fs.promises.readFile(artifact.jsonPath!, 'utf8')).replace(/^\uFEFF/u, '')) as JsonValue;
        const targeted = targetStandaloneFeatureLaunchJson(source, artifact.featurePath!);
        const workspaceRoot = vscode.workspace.getWorkspaceFolder(artifact.sourceUri)?.uri.fsPath
            || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        const runtimeRoot = this.resolveVanessaRuntimeDirectory(workspaceRoot);
        const identity = createHash('sha256').update(artifact.scenarioKey).digest('hex').slice(0, 12);
        const filename = path.basename(artifact.featurePath!, '.feature').replace(/[^\p{L}\p{N}._-]+/gu, '_') || 'feature';
        const runtimePath = path.join(runtimeRoot, 'standalone', `${filename}_${identity}.json`);
        await fs.promises.mkdir(path.dirname(runtimePath), { recursive: true });
        await fs.promises.writeFile(runtimePath, JSON.stringify(targeted, null, 2), 'utf8');
        await this.ensureUniqueVanessaRuntimePathsInJson(runtimePath, artifact.scenarioName, workspaceRoot, true);
        this._standaloneFeatureRuntimeJsonPaths.add(path.resolve(runtimePath));
        return runtimePath;
    }

    public async renameScenarioForActiveEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            kotUi.showWarningMessage(this.t('No active editor.'));
            return;
        }

        const document = editor.document;
        if (!isScenarioYamlFile(document) && !isProcessYamlFile(document)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to rename scenario.'));
            return;
        }

        const catalog = await this.ensureFreshScenarioCatalog();
        const scenarioInfo = catalog.byUri.get(document.uri.toString());
        if (!scenarioInfo) {
            kotUi.showWarningMessage(this.t('Scenario for active file was not found in cache.'));
            return;
        }

        await this.renameScenario({ name: scenarioInfo.name, uri: document.uri.toString() });
    }

    public notifyProcessSourceFilesChanged(uris: readonly vscode.Uri[]): void {
        const names = new Set<string>();
        for (const uri of uris) {
            for (const name of this.getScenarioNamesRelatedToUri(uri)) { names.add(name); }
            for (const name of this.getScenarioNamesByArtifactSourceUri(uri)) { names.add(name); }
        }
        this.markBuiltArtifactsAsStale(names);
        this.sendRunArtifactsStateToWebview();
        this.invalidateScenarioCatalog();
    }

    public async openMainScenarioTestSettingsForActiveEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            kotUi.showWarningMessage(this.t('No active editor.'));
            return;
        }

        const document = editor.document;
        if (!isScenarioYamlFile(document) && !isProcessYamlFile(document)) {
            kotUi.showWarningMessage(this.t('Open a scenario YAML file to open run settings.'));
            return;
        }

        const catalog = await this.ensureFreshScenarioCatalog();
        const scenarioInfo = catalog.byUri.get(document.uri.toString());
        if (!scenarioInfo) {
            kotUi.showWarningMessage(this.t('Scenario for active file was not found in cache.'));
            return;
        }

        await this.openMainScenarioTestSettings({ name: scenarioInfo.name, uri: document.uri.toString() });
    }

    public async getProjectScenarioGroups(): Promise<readonly ProjectGroup[]> {
        const env = projectLibraryEnvironment();
        const groups = (await loadProjectLibraryOwnedGroups(env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved))
            .filter(group => group.sections.some(section => section === 'main' || section === 'process'));
        const display = new ProjectGroupDisplayOrder(this._context.workspaceState);
        const priorities = new Map<string, Map<string, number>>();
        for (const root of new Set(groups.map(group => group.projectRoot))) {
            const owned = groups.filter(group => group.projectRoot === root);
            for (const section of ['main', 'process', 'standalone'] as const) {
                priorities.set(JSON.stringify([root, section]), new Map(display.ordered(root, section, owned).map((group, index) => [group.id, index])));
            }
        }
        this._projectLibraryGroups = groups.map(group => ({ ...group, displayOrders: Object.fromEntries(
            group.sections.map(section => [section, priorities.get(JSON.stringify([group.projectRoot, section]))?.get(group.id) ?? -1])) }));
        return this._projectLibraryGroups;
    }

    private async reorderProjectLibrary(message: Record<string, unknown>): Promise<void> {
        if (this._isBuildInProgress || this._isScenarioRepairInProgress) { return; }
        const section = message.section;
        const projectRoot = message.projectRoot;
        if ((section !== 'main' && section !== 'process') || typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)
            || typeof message.groupId !== 'string' || (message.beforeId !== undefined && typeof message.beforeId !== 'string')) { return; }
        const env = projectLibraryEnvironment();
        const allowedRoots = new Set([...env.workspaceRoots, ...env.scanRoots.map(root => resolveProjectLibraryRoot(root, env.workspaceRoots, env.scanRoots))].map(root => path.resolve(root)));
        if (!allowedRoots.has(projectRoot)) { return; }
        try {
            if (message.type === 'group') {
                const groups = await loadProjectLibraryOwnedGroups(env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved);
                await new ProjectGroupDisplayOrder(this._context.workspaceState).move(projectRoot, section,
                    groups.filter(group => group.projectRoot === projectRoot), message.groupId, message.beforeId as string | undefined,
                    message.expectedIds as readonly string[]);
            } else if (message.type === 'item' && typeof message.uri === 'string') {
                const catalog = await this.ensureFreshScenarioCatalog();
                const info = catalog.byUri.get(message.uri);
                if (!info || info.yamlFileUri.scheme !== 'file' || (info.kind === 'process' ? 'process' : 'main') !== section
                    || !info.tabName || resolveProjectLibraryRoot(info.yamlFileUri.fsPath, env.workspaceRoots, env.scanRoots) !== projectRoot) { return; }
                const identity = resolveProjectEntityIdentity(info.yamlFileUri.fsPath, projectRoot, section === 'process' ? 'process' : 'scenario', info.uid);
                const sources = [...catalog.byUri.values()].filter(candidate => candidate.yamlFileUri.scheme === 'file'
                    && resolveProjectLibraryRoot(candidate.yamlFileUri.fsPath, env.workspaceRoots, env.scanRoots) === projectRoot)
                    .map(candidate => resolveProjectEntityIdentity(candidate.yamlFileUri.fsPath, projectRoot,
                        candidate.kind === 'process' ? 'process' : 'scenario', candidate.uid));
                const expected = [message.expectedSource, message.expectedDestination].flatMap(value => Array.isArray(value) ? value : []);
                const affectedKeys = new Set(expected.map(value => value?.key));
                const assertSaved = (root: string) => {
                    assertProjectMetadataSaved(root);
                    assertProjectOrderingSourcesSaved(sources.filter(source => affectedKeys.has(projectEntityKey(source)))
                        .map(source => path.join(root, source.relativePath)));
                };
                const snapshot = await createProjectLibraryStore(projectRoot, env.workspaceRoots, env.scanRoots, assertSaved, sources).moveEntity(section, identity,
                    message.groupId, message.beforeId as string | undefined,
                    message.expectedSource as import('./projectLibraryStore').ProjectEntityOrderState[],
                    message.expectedDestination as import('./projectLibraryStore').ProjectEntityOrderState[]);
                cacheProjectLibrarySnapshot(projectRoot, snapshot);
                const current = this.getScenarioCatalog();
                if (current) {
                    this.publishScenarioCatalog(buildScenarioCatalog([...current.byUri.values()]
                        .map(candidate => applyCachedProjectScenarioMetadata(candidate, env.workspaceRoots, env.scanRoots))));
                }
            } else { return; }
            await this.getProjectScenarioGroups();
            if (message.type === 'group') {
                const catalog = await this.ensureFreshScenarioCatalog();
                this.publishScenarioCatalog(catalog);
            }
            await this.refreshFromExternalStateChange({ refreshCache: false });
        } catch (error) {
            kotUi.showWarningMessage(this.t('Could not change library order: {0}', error instanceof Error ? error.message : String(error)));
        }
    }

    public async changeScenarioGroup(target?: vscode.Uri): Promise<void> {
        const uri = target ?? vscode.window.activeTextEditor?.document.uri;
        if (!uri) { return; }
        const document = await vscode.workspace.openTextDocument(uri);
        await this.ensureFreshScenarioCatalog();
        const info = projectedProjectScenario(document);
        if (!info || (info.kind !== 'process' && !info.tabName)) { return; }
        const version = document.version;
        const section = info.kind === 'process' ? 'process' : 'main';
        const env = projectLibraryEnvironment();
        const root = resolveProjectLibraryRoot(uri.fsPath, env.workspaceRoots, env.scanRoots);
        assertProjectMetadataSaved(root);
        const store = createProjectLibraryStore(root, env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved);
        const groups = (projectFormat(root).kind === 'v3' ? await store.readGroups() : getCachedProjectLibrarySnapshot(root)?.groups ?? [])
            .filter(group => group.sections.includes(section));
        const selected = await kotUi.showQuickPick([
            { label: this.t('Ungrouped'), id: '', create: false },
            ...groups.map(group => ({ label: group.name, id: group.id, create: false })), { label: this.t('New group…'), id: '', create: true }
        ], { title: this.t('Choose a group'), ignoreFocusOut: true });
        if (!selected) { return; }
        let groupId = selected.id;
        if (selected.create) {
            const name = await kotUi.showInputBox({ title: this.t('New group'), prompt: this.t('Enter group name'),
                ignoreFocusOut: true, validateInput: value => value.trim() ? null : this.t('Group name cannot be empty.') });
            if (!name?.trim()) { return; }
            groupId = (await store.ensureGroup(name.trim(), section)).id;
        } else if (groupId) {
            const local = (projectFormat(root).kind === 'v3' ? await store.readGroups() : getCachedProjectLibrarySnapshot(root)?.groups ?? []).find(group => group.id === groupId);
            if (!local || local.name !== selected.label) { kotUi.showWarningMessage(this.t('The group changed. Refresh the panel and try again.')); return; }
        }
        if (document.version !== version) { kotUi.showWarningMessage(this.t('The scenario changed. Run the command again.')); return; }
        if (!await persistProjectMetadata(document, { groupId })) { return; }
        const catalog = this.getScenarioCatalog();
        if (catalog) {
            this.publishScenarioCatalog(buildScenarioCatalog([...catalog.byUri.values()]
                .map(candidate => applyCachedProjectScenarioMetadata(candidate, env.workspaceRoots, env.scanRoots))));
        }
        await this.getProjectScenarioGroups();
        await this.refreshFromExternalStateChange({ refreshCache: false });
    }

    private async createScenarioGroup(section: ProjectSection): Promise<void> {
        const name = await kotUi.showInputBox({ title: this.t('New group'), prompt: this.t('Enter group name'),
            ignoreFocusOut: true, validateInput: value => value.trim() ? null : this.t('Group name cannot be empty.') });
        if (!name?.trim()) { return; }
        try {
            const env = projectLibraryEnvironment();
            const workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri;
            const sourceRoot = workspaceRoot
                ? section === 'process' ? resolveProcessScanRootFsPath(workspaceRoot) : resolveScanDirFsPath(workspaceRoot)
                : env.workspaceRoots[0];
            if (!sourceRoot) { throw new Error(this.t('Please open a project folder.')); }
            const root = resolveProjectLibraryRoot(sourceRoot, env.workspaceRoots, env.scanRoots);
            assertProjectMetadataSaved(root);
            await createProjectLibraryStore(root, env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved).ensureGroup(name.trim(), section);
            await this.refreshFromExternalStateChange({ refreshCache: true });
        } catch (error) {
            kotUi.showErrorMessage(this.t('Could not create group: {0}', error instanceof Error ? error.message : String(error)));
        }
    }

    private async renameGroup(groupName: string, groupId?: string): Promise<void> {
        if (!groupName.trim()) { return; }
        await this.ensureFreshScenarioCatalog();
        const env = projectLibraryEnvironment();
        const groups = await this.getProjectScenarioGroups();
        const group = groups.find(item => groupId ? item.id === groupId && item.name === groupName.trim() : item.name === groupName.trim());
        if (!group) { kotUi.showWarningMessage(this.t('The group changed. Refresh the panel and try again.')); return; }
        const roots = new Set([...env.workspaceRoots, ...env.scanRoots.map(root => resolveProjectLibraryRoot(root, env.workspaceRoots, env.scanRoots))]);
        const targets: string[] = [];
        for (const root of roots) {
            if ((await createProjectLibraryStore(root, env.workspaceRoots, env.scanRoots, assertProjectMetadataSaved).read()).groups.some(value => value.id === group.id && value.name === group.name)) { targets.push(root); }
        }
        const name = await kotUi.showInputBox({ title: this.t('Rename group'), prompt: this.t('Enter new group name'),
            value: group.name, ignoreFocusOut: true, validateInput: value => value.trim() ? null : this.t('Group name cannot be empty.') });
        if (!name?.trim() || name.trim() === group.name) { return; }
        try {
            await renameProjectLibraryGroup(group.id, group.name, name.trim(), targets, assertProjectMetadataSaved, env.scanRoots);
            if (targets.length) { await this.refreshFromExternalStateChange({ refreshCache: true }); }
        } catch (error) {
            kotUi.showErrorMessage(this.t('Failed to rename group "{0}": {1}', group.name, error instanceof Error ? error.message : String(error)));
        }
    }

    private async renameScenario(target: ScenarioTarget): Promise<void> {
        const trimmedScenarioName = target.name.trim();
        if (!trimmedScenarioName) {
            return;
        }

        const scenarioInfo = await this.resolveScenarioOperationTarget({ ...target, name: trimmedScenarioName });
        if (!scenarioInfo) {
            return;
        }
        if (scenarioInfo.kind === 'process') {
            const { changeProcessIdentityFromEditor } = await import('./processEditorCommands.js');
            await changeProcessIdentityFromEditor(this._context, 'name', scenarioInfo.yamlFileUri);
            return;
        }
        if (!await this.resolveScenarioOperationTarget({ ...target, name: trimmedScenarioName }, { requireUnambiguousName: true })) {
            return;
        }
        const isMainScenario = this.isMainScenario(scenarioInfo);

        const catalog = await this.ensureFreshScenarioCatalog();
        const knownLowerNames = new Set<string>(
            catalog.all.map(item => item.name.trim().toLowerCase())
        );
        const knownLowerCodes = new Set<string>(
            catalog.all
                .map(item => (item.scenarioCode || '').trim().toLowerCase())
                .filter(code => code.length > 0)
        );
        const currentLowerName = trimmedScenarioName.toLowerCase();
        const currentLowerCode = (scenarioInfo.scenarioCode || '').trim().toLowerCase();

        const newScenarioNameRaw = await kotUi.showInputBox({
            title: this.t('Rename scenario'),
            prompt: this.t('Enter new scenario name'),
            value: trimmedScenarioName,
            ignoreFocusOut: true,
            validateInput: value => {
                const candidate = value.trim();
                if (!candidate) {
                    return this.t('Scenario name cannot be empty.');
                }
                const lower = candidate.toLowerCase();
                if (lower !== currentLowerName && knownLowerNames.has(lower)) {
                    return this.t('Scenario name "{0}" already exists.', candidate);
                }
                if (isMainScenario && lower !== currentLowerCode && knownLowerCodes.has(lower)) {
                    return this.t('Scenario code "{0}" already exists.', candidate);
                }
                return null;
            }
        });
        if (!newScenarioNameRaw) {
            return;
        }

        const newScenarioName = newScenarioNameRaw.trim();
        if (newScenarioName === trimmedScenarioName) {
            return;
        }

        const nextScenarioCode = isMainScenario ? newScenarioName : undefined;
        const scenarioDirectory = path.dirname(scenarioInfo.yamlFileUri.fsPath);
        const scenarioDirectoryUri = vscode.Uri.file(scenarioDirectory);
        const targetScenarioDirectory = isMainScenario
            ? path.join(path.dirname(scenarioDirectory), newScenarioName)
            : scenarioDirectory;
        const targetScenarioDirectoryUri = vscode.Uri.file(targetScenarioDirectory);
        const testDirectory = path.join(scenarioDirectory, 'test');
        const testConfigUris: vscode.Uri[] = [];
        if (fs.existsSync(testDirectory) && fs.statSync(testDirectory).isDirectory()) {
            for (const entry of fs.readdirSync(testDirectory, { withFileTypes: true })) {
                if (!entry.isFile()) {
                    continue;
                }
                if (!/\.yaml$/i.test(entry.name)) {
                    continue;
                }
                testConfigUris.push(vscode.Uri.file(path.join(testDirectory, entry.name)));
            }
        }

        let mainTestFileRename:
            | {
                fromFileName: string;
                toFileName: string;
            }
            | null = null;
        if (isMainScenario && testConfigUris.length > 0) {
            const lowerScenarioName = trimmedScenarioName.toLowerCase();
            const exactMatch = testConfigUris.find(uri => {
                const base = path.basename(uri.fsPath).toLowerCase();
                return base === `${lowerScenarioName}.yaml`;
            });
            const fallback = exactMatch || (testConfigUris.length === 1 ? testConfigUris[0] : undefined);
            if (fallback) {
                const ext = path.extname(fallback.fsPath) || '.yaml';
                const fromFileName = path.basename(fallback.fsPath);
                const toFileName = `${newScenarioName}${ext}`;
                if (fromFileName !== toFileName) {
                    mainTestFileRename = {
                        fromFileName,
                        toFileName
                    };
                }
            }
        }

        const directoryWillBeRenamed = isMainScenario && !this.areUrisEqual(scenarioDirectoryUri, targetScenarioDirectoryUri);
        if (directoryWillBeRenamed && fs.existsSync(targetScenarioDirectory)) {
            kotUi.showWarningMessage(
                this.t('Rename target already exists: {0}', targetScenarioDirectory)
            );
            return;
        }
        if (mainTestFileRename) {
            const targetTestFilePath = path.join(
                directoryWillBeRenamed ? targetScenarioDirectory : testDirectory,
                mainTestFileRename.toFileName
            );
            if (fs.existsSync(targetTestFilePath)) {
                kotUi.showWarningMessage(
                    this.t('Rename target already exists: {0}', targetTestFilePath)
                );
                return;
            }
        }

        const involvedUris = [scenarioInfo.yamlFileUri, ...testConfigUris];
        const dirtyDocuments = vscode.workspace.textDocuments.filter(document =>
            document.isDirty && involvedUris.some(uri => this.areUrisEqual(uri, document.uri))
        );
        if (dirtyDocuments.length > 0) {
            kotUi.showWarningMessage(
                this.t('Save modified files before renaming scenario "{0}".', trimmedScenarioName)
            );
            return;
        }

        type IdentityMutationTarget = {
            kind: 'scenario' | 'test';
            fileName: string;
        };
        let identityMutationPlan: ReturnType<typeof planScenarioIdentityRename<IdentityMutationTarget>>;
        try {
            const identitySources: Array<{
                key: IdentityMutationTarget;
                content: string;
                kind: 'scenario' | 'test';
            }> = [{
                key: {
                    kind: 'scenario',
                    fileName: path.basename(scenarioInfo.yamlFileUri.fsPath)
                },
                kind: 'scenario',
                content: path.basename(scenarioInfo.yamlFileUri.fsPath) === 'meta.yaml' ? await (await import('./spprScenarioFiles.js')).readScenarioSource(scenarioInfo.yamlFileUri) : Buffer.from(
                    await vscode.workspace.fs.readFile(scenarioInfo.yamlFileUri)
                ).toString('utf8')
            }];
            for (const testConfigUri of testConfigUris) {
                identitySources.push({
                    key: {
                        kind: 'test',
                        fileName: path.basename(testConfigUri.fsPath)
                    },
                    kind: 'test',
                    content: Buffer.from(
                        await vscode.workspace.fs.readFile(testConfigUri)
                    ).toString('utf8')
                });
            }
            identityMutationPlan = planScenarioIdentityRename(
                identitySources,
                newScenarioName,
                nextScenarioCode
            );
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to rename scenario "{0}": {1}', trimmedScenarioName, error?.message || String(error))
            );
            return;
        }

        const oldScenarioUriString = scenarioInfo.yamlFileUri.toString();
        let scenarioYamlUriAfterRename = scenarioInfo.yamlFileUri;
        let currentTestDirectory = testDirectory;

        let changedFiles = 0;
        let scenarioDirectoryRenamed = false;
        let mainTestFileRenamed = false;
        try {
            if (directoryWillBeRenamed) {
                await vscode.workspace.fs.rename(scenarioDirectoryUri, targetScenarioDirectoryUri, { overwrite: false });
                scenarioDirectoryRenamed = true;
                changedFiles++;
                scenarioYamlUriAfterRename = vscode.Uri.file(
                    path.join(targetScenarioDirectory, path.basename(scenarioInfo.yamlFileUri.fsPath))
                );
                currentTestDirectory = path.join(targetScenarioDirectory, 'test');
            }

            if (mainTestFileRename) {
                const sourceTestFileUri = vscode.Uri.file(path.join(currentTestDirectory, mainTestFileRename.fromFileName));
                const targetTestFileUri = vscode.Uri.file(path.join(currentTestDirectory, mainTestFileRename.toFileName));
                if (!this.areUrisEqual(sourceTestFileUri, targetTestFileUri)) {
                    await vscode.workspace.fs.rename(sourceTestFileUri, targetTestFileUri, { overwrite: false });
                    mainTestFileRenamed = true;
                    changedFiles++;
                }
            }

            const preparedWrites = identityMutationPlan.map(planned => {
                let targetUri = scenarioYamlUriAfterRename;
                if (planned.key.kind === 'test') {
                    const targetFileName = mainTestFileRename
                        && planned.key.fileName === mainTestFileRename.fromFileName
                        ? mainTestFileRename.toFileName
                        : planned.key.fileName;
                    targetUri = vscode.Uri.file(path.join(currentTestDirectory, targetFileName));
                }
                return { key: targetUri, before: planned.before, after: planned.content };
            });
            changedFiles += await applyPreparedFileWrites(preparedWrites, async (uri, content) => {
                await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf8'));
            });
        } catch (error: any) {
            const rollbackErrors: unknown[] = [];
            if (mainTestFileRenamed && mainTestFileRename) {
                try {
                    await vscode.workspace.fs.rename(
                        vscode.Uri.file(path.join(currentTestDirectory, mainTestFileRename.toFileName)),
                        vscode.Uri.file(path.join(currentTestDirectory, mainTestFileRename.fromFileName)),
                        { overwrite: false }
                    );
                } catch (rollbackError) {
                    rollbackErrors.push(rollbackError);
                }
            }
            if (scenarioDirectoryRenamed) {
                try {
                    await vscode.workspace.fs.rename(targetScenarioDirectoryUri, scenarioDirectoryUri, { overwrite: false });
                } catch (rollbackError) {
                    rollbackErrors.push(rollbackError);
                }
            }
            const displayedError = rollbackErrors.length > 0
                ? new AggregateError([error, ...rollbackErrors], 'Rename rollback was incomplete')
                : error;
            kotUi.showErrorMessage(
                this.t(
                    'Failed to rename scenario "{0}": {1}',
                    trimmedScenarioName,
                    displayedError?.message || String(displayedError)
                )
            );
            return;
        }

        if (changedFiles === 0) {
            kotUi.showWarningMessage(this.t('No files were updated for scenario "{0}".', trimmedScenarioName));
            return;
        }

        const favorites = this.getFavoriteEntries();
        let favoritesChanged = false;
        for (let index = 0; index < favorites.length; index++) {
            if (favorites[index].uri !== oldScenarioUriString) {
                continue;
            }
            favorites[index] = {
                ...favorites[index],
                uri: scenarioYamlUriAfterRename.toString(),
                name: newScenarioName,
                scenarioCode: nextScenarioCode ?? favorites[index].scenarioCode
            };
            favoritesChanged = true;
        }
        if (favoritesChanged) {
            await this.saveFavoriteEntries(favorites);
        }
        if (oldScenarioUriString !== scenarioYamlUriAfterRename.toString()) {
            await this.handleScenarioFilesRenamed([{
                oldUri: scenarioInfo.yamlFileUri,
                newUri: scenarioYamlUriAfterRename
            }]);
        }

        this.markBuiltArtifactsAsStale([trimmedScenarioName, newScenarioName]);
        this.sendRunArtifactsStateToWebview();
        await this.refreshTestCacheFromDisk('renameScenario');
        if (this._view?.visible) {
            await this._sendInitialState(this._view.webview);
        }
        this.handleActiveEditorChanged(vscode.window.activeTextEditor);
        this.sendRelationshipStateToWebview();

        kotUi.showInformationMessage(
            this.t('Scenario "{0}" was renamed to "{1}". Updated files: {2}.', trimmedScenarioName, newScenarioName, String(changedFiles))
        );
    }

    private async openMainScenarioTestSettings(target: ScenarioTarget): Promise<void> {
        const trimmedScenarioName = target.name.trim();
        if (!trimmedScenarioName) {
            return;
        }

        const scenarioInfo = await this.resolveScenarioOperationTarget({ ...target, name: trimmedScenarioName });
        if (!scenarioInfo) {
            return;
        }
        if (scenarioInfo.kind === 'process') {
            const { openProcessTestSettingsFromEditor } = await import('./processEditorCommands.js');
            await openProcessTestSettingsFromEditor(this._context, scenarioInfo.yamlFileUri);
            return;
        }

        if (!this.isMainScenario(scenarioInfo)) {
            kotUi.showWarningMessage(this.t('Open run settings is available for main scenarios only.'));
            return;
        }

        const testConfigUri = this.resolveMainScenarioTestConfigUri(scenarioInfo);
        if (!testConfigUri) {
            kotUi.showWarningMessage(this.t('Run settings file was not found for scenario "{0}".', trimmedScenarioName));
            return;
        }

        try {
            const document = await vscode.workspace.openTextDocument(testConfigUri);
            await vscode.window.showTextDocument(document, { preview: false });
        } catch (error: any) {
            kotUi.showErrorMessage(this.t('Failed to open run settings file: {0}', error?.message || String(error)));
        }
    }

    public async deleteScenarioTarget(target: ScenarioTarget): Promise<boolean> {
        try {
            const result = await deleteScenarioDefinition(this._context, target, this._definitionReferenceServices);
            if (!result) { return false; }
            for (const uri of result.deletedUris) {
                this.removeScenarioCustomInfobasePathsForUris([uri]);
                await this.removeFavoriteEntriesUnderDirectory(uri);
            }
            await this.removeMainScenarioSelectionStatesForUris(result.deletedUris);
            this.cleanupDeletedScenarioRuntimeState(result.scenario.name, getScenarioRuntimeKey(result.scenario));
            this.sendRunArtifactsStateToWebview();
            await this.refreshTestCacheFromDisk('deleteScenarioDefinition');
            this.pruneScenarioBuildArtifactsByCache();
            this.sendRunArtifactsStateToWebview();
            if (this._view?.visible) { await this._sendInitialState(this._view.webview); }
            this.handleActiveEditorChanged(vscode.window.activeTextEditor);
            this.sendRelationshipStateToWebview();
            kotUi.showInformationMessage(this.t('Definition "{0}" was deleted.', result.scenario.name));
            return true;
        } catch (error) {
            await kotUi.showErrorMessage(this.t('Failed to delete definition: {0}', error instanceof Error ? error.message : String(error)));
            return false;
        }
    }

    private async deleteMainScenario(target: ScenarioTarget): Promise<void> {
        await this.deleteScenarioTarget(target);
    }

    private isBuildCancelledError(error: unknown): error is BuildCancelledError {
        if (error instanceof BuildCancelledError) {
            return true;
        }
        return error instanceof Error && error.name === 'BuildCancelledError';
    }

    private throwIfBuildCancellationRequested(): void {
        if (this._buildCancellationRequested) {
            throw new BuildCancelledError(this.t('Build was cancelled by user.'));
        }
    }

    private async terminateChildProcessTree(
        child: cp.ChildProcess,
        outputChannel: vscode.OutputChannel
    ): Promise<void> {
        const pid = child.pid;
        if (!pid || pid <= 0) {
            return;
        }

        try {
            if (process.platform === 'win32') {
                await new Promise<void>((resolve, reject) => {
                    const killer = cp.spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
                        windowsHide: true,
                        shell: false
                    });
                    let stderrText = '';
                    killer.stderr?.on('data', data => {
                        stderrText += data.toString();
                    });
                    killer.on('error', reject);
                    killer.on('close', code => {
                        if (code === 0) {
                            resolve();
                            return;
                        }
                        reject(new Error(stderrText.trim() || `taskkill exited with code ${String(code)}`));
                    });
                });
            } else {
                try {
                    process.kill(pid, 'SIGTERM');
                } catch (error: any) {
                    if (error?.code !== 'ESRCH') {
                        throw error;
                    }
                }

                await new Promise(resolve => setTimeout(resolve, 350));

                if (child.exitCode === null && child.signalCode === null) {
                    try {
                        process.kill(pid, 'SIGKILL');
                    } catch (error: any) {
                        if (error?.code !== 'ESRCH') {
                            throw error;
                        }
                    }
                }
            }

            this.outputAdvanced(outputChannel, this.t('Requested termination for build process PID {0}.', String(pid)));
        } catch (error: any) {
            this.outputAdvanced(
                outputChannel,
                this.t('Failed to terminate build process PID {0}: {1}', String(pid), error?.message || String(error))
            );
        }
    }

    private async requestBuildCancellation(): Promise<void> {
        if (!this._isBuildInProgress) {
            kotUi.showInformationMessage(this.t('No build is currently running.'));
            return;
        }

        if (this._buildCancellationRequested) {
            this.outputInfo(this.getOutputChannel(), this.t('Build cancellation is already in progress.'));
            return;
        }

        this._buildCancellationRequested = true;
        const outputChannel = this.getOutputChannel();
        this.outputInfo(outputChannel, this.t('Build cancellation requested. Stopping started 1C processes...'));

        if (this._view?.webview) {
            this._view.webview.postMessage({
                command: 'updateStatus',
                text: this.t('Cancelling build...'),
                enableControls: false,
                target: 'assemble'
            });
        }

        const activeProcesses = Array.from(this._activeBuildProcesses);
        if (activeProcesses.length === 0) {
            this.outputAdvanced(outputChannel, this.t('No active build processes were found at cancellation time.'));
            return;
        }

        await Promise.allSettled(activeProcesses.map(child => this.terminateChildProcessTree(child, outputChannel)));
    }

    /**
     * Публичный метод для принудительного обновления данных панели.
     * Может быть вызван извне, например, после создания нового сценария.
     */
    public async refreshPanelData() {
        if (this._view && this._view.webview && this._view.visible) {
            console.log("[PhaseSwitcherProvider] Refreshing panel data programmatically...");
            this.invalidateScenarioCatalog(true);
            await this._sendInitialState(this._view.webview);
        } else {
            console.log("[PhaseSwitcherProvider] Panel not visible or not resolved, cannot refresh programmatically yet. Will refresh on next resolve/show.");
            // Можно установить флаг, чтобы _sendInitialState вызвался при следующем resolveWebviewView или onDidChangeVisibility
            this.invalidateScenarioCatalog();
        }
    }

    public async refreshCombinedScenarioJsonArtifacts(): Promise<void> {
        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!workspaceRootUri) {
            return;
        }

        await this.ensureFreshScenarioCatalog();
        await this.restoreScenarioBuildArtifactsFromDiskIfNeeded(workspaceRootUri);
        if (this._scenarioBuildArtifacts.size === 0) {
            return;
        }

        for (const artifact of this._scenarioBuildArtifacts.values()) {
            if (artifact.jsonPath) {
                await assertKotPath(artifact.jsonPath);
                await assertKotPath(this.getCombinedScenarioJsonArtifactPath(artifact.jsonPath), true);
            }
        }
        await this.ensureCombinedScenarioJsonArtifacts(workspaceRootUri.fsPath);
        this.sendRunArtifactsStateToWebview();
    }

    public async getCompiledScenarioResources(
        resource?: vscode.Uri
    ): Promise<ReadonlyMap<string, CompiledScenarioResources>> {
        const workspaceRootUri = resource
            ? vscode.workspace.getWorkspaceFolder(resource)?.uri
            : vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!workspaceRootUri) {
            return new Map();
        }
        await this.ensureFreshScenarioCatalog();
        await this.restoreScenarioBuildArtifactsFromDiskIfNeeded(workspaceRootUri);
        const resources = new Map<string, CompiledScenarioResources>();
        for (const [scenarioKey, artifact] of this._scenarioBuildArtifacts) {
            const compiled = artifact.featurePath
                ? compiledScenarioResourcesFromFeaturePath(artifact.featurePath)
                : null;
            if (compiled) {
                resources.set(scenarioKey, compiled);
            }
        }
        return resources;
    }

    public async findSourceForCompiledFeature(feature: vscode.Uri): Promise<vscode.Uri | undefined> {
        const sources = await this.compiledFeatureSources(feature);
        if (sources.size > 1) { throw new Error(this.t('The generated feature has more than one source. Open the required YAML source.')); }
        return sources.size === 1 ? vscode.Uri.parse([...sources][0], true) : undefined;
    }

    public async isCompiledFeature(feature: vscode.Uri): Promise<boolean> {
        return (await this.compiledFeatureSources(feature)).size > 0;
    }

    public async listSourcesForCompiledFeature(feature: vscode.Uri): Promise<vscode.Uri[]> {
        return [...await this.compiledFeatureSources(feature)].map(uri => vscode.Uri.parse(uri, true));
    }

    public compiledFeatureForSource(source: vscode.Uri): vscode.Uri | undefined {
        const path = this.normalizeFilePathForComparison(source.fsPath);
        const artifact = [...this._scenarioBuildArtifacts.values()].find(item => item.featurePath &&
            this.normalizeFilePathForComparison(item.sourceUri.fsPath) === path);
        return artifact?.featurePath ? vscode.Uri.file(artifact.featurePath) : undefined;
    }

    private async compiledFeatureSources(feature: vscode.Uri): Promise<Set<string>> {
        return new Set((await this.compiledFeatureArtifacts(feature)).map(artifact => artifact.sourceUri?.toString())
            .filter((uri): uri is string => !!uri));
    }

    private async compiledFeatureArtifacts(feature: vscode.Uri): Promise<ScenarioBuildArtifact[]> {
        // SPPR can emit to an absolute FeatureFolder outside the workspace.
        const folders = vscode.workspace.workspaceFolders;
        const root = vscode.workspace.getWorkspaceFolder(feature)?.uri ??
            (!this._startupArtifactsRestoreAttempted && !this._scenarioBuildArtifacts.size && folders?.length === 1 ? folders[0].uri : undefined);
        if (root) {
            await this.ensureFreshScenarioCatalog();
            await this.restoreScenarioBuildArtifactsFromDiskIfNeeded(root);
        }
        const normalized = this.normalizeFilePathForComparison(feature.fsPath);
        return [...this._scenarioBuildArtifacts.values()]
            .filter(artifact => artifact.featurePath && this.normalizeFilePathForComparison(artifact.featurePath) === normalized);
    }

    public async readCompiledVanessaSettings(feature: vscode.Uri, explicit = false) {
        if (feature.scheme !== 'file' || !/\.feature$/iu.test(feature.fsPath)) { return undefined; }
        const artifacts = (await this.compiledFeatureArtifacts(feature).catch(error => {
            if (explicit) { throw error; }
            return [];
        })).filter(item => item.combinedJsonPath || item.jsonPath);
        const paths = new Set(artifacts.map(item => this.normalizeFilePathForComparison((item.combinedJsonPath || item.jsonPath)!)));
        if (paths.size > 1) {
            if (explicit) { throw new Error(this.t('Multiple tests share this compiled feature. Apply the required test settings from the Test Manager.')); }
            return undefined;
        }
        const artifact = artifacts[0];
        if (!artifact) { return undefined; }
        try { return await this.readBuiltVanessaSettings(artifact.scenarioName, artifact); }
        catch (error) {
            if (!explicit && (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') { return undefined; }
            throw error;
        }
    }

    public attachVanessaManagedRunner(runner: (request: VanessaManagedRunRequest) => Promise<VanessaManagedRunResult>,
        applySettings?: PhaseSwitcherProvider['_applyBuiltVanessaSettings']): void {
        this._vanessaManagedRunner = runner;
        this._applyBuiltVanessaSettings = applySettings;
    }

    public async openScenarioInVanessaManualFromCommandPalette(): Promise<void> {
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return;
        }

        this.pruneScenarioBuildArtifactsByCache();
        if (this._scenarioBuildArtifacts.size === 0) {
            kotUi.showWarningMessage(
                this.t('No build artifacts found. Build tests first in current session.')
            );
            return;
        }

        const scenarioKeys = Array.from(this._scenarioBuildArtifacts.keys());
        scenarioKeys.sort((a, b) => {
            const nameA = this._scenarioBuildArtifacts.get(a)?.scenarioName || '';
            const nameB = this._scenarioBuildArtifacts.get(b)?.scenarioName || '';
            const statusA = this._scenarioExecutionStates.get(a)?.status || 'idle';
            const statusB = this._scenarioExecutionStates.get(b)?.status || 'idle';
            const failedA = statusA === 'failed' ? 1 : 0;
            const failedB = statusB === 'failed' ? 1 : 0;
            if (failedA !== failedB) {
                return failedB - failedA;
            }
            return nameA.localeCompare(nameB);
        });

        const quickPickItems: ScenarioArtifactQuickPickItem[] = scenarioKeys.map(scenarioKey => {
            const artifact = this._scenarioBuildArtifacts.get(scenarioKey)!;
            const executionState = this._scenarioExecutionStates.get(scenarioKey);
            const status = executionState?.status || 'idle';
            const stale = this._staleBuiltScenarioNames.has(scenarioKey);
            const modes = [
                artifact?.featurePath ? 'feature' : '',
                artifact?.jsonPath ? 'json' : ''
            ].filter(Boolean).join('/');
            const statusText = status === 'failed'
                ? this.t('Last run failed')
                : (status === 'passed'
                    ? this.t('Last run passed')
                    : (status === 'running'
                        ? this.t('Run in progress')
                        : this.t('Ready to run')));
            const staleSuffix = stale ? ` • ${this.t('Build is stale')}` : '';
            return {
                label: artifact.scenarioName,
                description: `${statusText}${staleSuffix}`,
                detail: modes ? this.t('Artifacts: {0}', modes) : undefined,
                scenarioKey
            };
        });

        const picked = await kotUi.showQuickPick(quickPickItems, {
            title: this.t('Open scenario in Vanessa (manual debug)'),
            placeHolder: this.t('Select scenario for Vanessa manual debug session.'),
            matchOnDescription: true,
            matchOnDetail: true,
            ignoreFocusOut: true
        });
        if (!picked) {
            return;
        }

        await this.openScenarioInVanessaManual(picked.label, picked.scenarioKey);
    }

    public async openVanessaFromSidebar(): Promise<void> {
        const mode = await kotUi.showQuickPick([
            {
                label: this.t('Run test (auto close)'),
                description: this.t('Runs the selected scenario and waits for completion.'),
                value: 'auto' as const
            },
            {
                label: this.t('Open for debugging (keep Vanessa open)'),
                description: this.t('Opens Vanessa for manual debugging without StartFeaturePlayer.'),
                value: 'debug' as const
            },
            {
                label: this.t('Configure debug clients'),
                description: this.t('Save clients for manual debug or use scenario parameters.'),
                value: 'clients' as const
            },
            { label: this.t('Control Vanessa from VS Code'), description: this.t('Start managed Vanessa or attach to an existing MCP session.'), value: 'control' as const }
        ], {
            title: this.t('Open Vanessa'),
            placeHolder: this.t('Choose launch mode'),
            ignoreFocusOut: true
        });
        if (!mode) {
            return;
        }

        if (mode.value === 'control') {
            await vscode.commands.executeCommand('kotTestToolkit.vanessaControl');
            return;
        }
        if (mode.value === 'clients') {
            await this.configureVanessaDebugClients();
            return;
        }
        if (mode.value === 'debug') {
            await this.openVanessaStandaloneDebug();
            return;
        }
        await this.pickScenarioForVanessaRun();
    }

    public toggleAllGroupsFromSidebar(): void {
        void this._view?.webview.postMessage({ command: 'toggleAllGroups' });
    }

    private getVanessaDebugClientStore(): VanessaDebugClientStore {
        return new VanessaDebugClientStore(this._context.workspaceState, this._context.secrets);
    }

    private async editVanessaDebugClients(initial?: VanessaDebugClientSelection): Promise<VanessaDebugClientSelection | null> {
        const { configureVanessaDebugClientSelection } = await import('./vanessaDebugClientConfiguration.js');
        const ui: DebugClientConfigurationUi = {
            pick: async (title, items) => kotUi.showQuickPick([...items], { title, ignoreFocusOut: true }),
            input: async options => kotUi.showInputBox({
                title: options.title, value: options.value, password: options.password,
                prompt: options.prompt, validateInput: options.validate, ignoreFocusOut: true
            }),
            folder: async current => {
                const filePath = current ? getFileInfobasePath(current) : undefined;
                const picked = await kotUi.showOpenDialog({
                    title: this.t('Choose file infobase folder'), canSelectFolders: true, canSelectFiles: false,
                    canSelectMany: false, defaultUri: filePath ? vscode.Uri.file(filePath) : undefined
                });
                return picked?.[0]?.fsPath;
            },
            managedInfobase: async current => {
                const { pickManagedInfobasePath } = await loadInfobaseManager();
                return (await pickManagedInfobasePath(this._context, this.t.bind(this), {
                    allowBuildOnly: false, allowCreateNew: false, allowedKinds: ['file', 'server'],
                    preferredInfobasePath: current, placeHolder: this.t('Debug client infobase')
                })) || undefined;
            }
        };
        return configureVanessaDebugClientSelection(initial, ui, this.t.bind(this));
    }

    public async configureVanessaDebugClients(): Promise<void> {
        if (!vscode.workspace.workspaceFolders?.length) {
            kotUi.showErrorMessage(this.t('Project folder must be opened.'));
            return;
        }
        const store = this.getVanessaDebugClientStore();
        let initial: VanessaDebugClientSelection | undefined;
        let catalogUnavailable = false;
        try { initial = await store.load(); }
        catch {
            catalogUnavailable = true;
            kotUi.showWarningMessage(this.t('Saved debug clients could not be loaded. Configure them again.'));
        }
        try {
            const selected = await this.editVanessaDebugClients(initial);
            if (!selected) { return; }
            if (catalogUnavailable) {
                const replace = this.t('Replace unavailable saved catalog');
                const confirmed = await kotUi.showWarningMessage(this.t(
                    'Replace all unavailable saved clients with the {0} re-entered clients? Other local catalog users and the previous Debug selection will be removed; live Vanessa clients are unchanged.', String(selected.clients.length)
                ), { modal: true }, replace);
                if (confirmed !== replace) { return; }
                await store.replaceUnavailableCatalog(selected);
            } else { await store.save(selected); }
            kotUi.showInformationMessage(selected.mode === 'clients'
                ? this.t('Saved {0} Vanessa debug clients. They will be reused for manual debug.', String(selected.clients.length))
                : this.t('Manual debug will use scenario client parameters.'));
        } catch {
            // SecretStorage errors may contain sensitive payloads. Never send them to logs or the webview.
            kotUi.showErrorMessage(this.t('Could not save Vanessa debug clients. Check secure storage and client settings.'));
        }
    }

    private async resolveVanessaDebugClientsForLaunch(): Promise<VanessaDebugClientSelection | null> {
        try {
            const { resolveVanessaDebugClientSelection } = await import('./vanessaDebugClientConfiguration.js');
            return await resolveVanessaDebugClientSelection(this.getVanessaDebugClientStore(), () => this.editVanessaDebugClients());
        } catch {
            kotUi.showErrorMessage(this.t('Saved debug clients could not be loaded. Configure them again.'));
            return null;
        }
    }

    private async writeVanessaManualDebugJson(source: JsonValue, selected: VanessaDebugClientSelection, name: string, workspaceRoot: string, mcpPort?: number): Promise<string> {
        const parameters = await this.loadVanessaLaunchOverlayParameters();
        const language = workspaceSettings.getConfiguration('kotTestToolkit').get<string>('editor.newScenarioLanguage', 'en');
        const launchJson = withVanessaAuthoringLanguageDefault(source, language === 'ru' ? 'ru' : 'en', parameters.additionalParameters);
        const overlay = applyVanessaManualDebugOverlay(launchJson, selected);
        const runtimeRoot = this.resolveVanessaRuntimeDirectory(workspaceRoot);
        const finalOverlay = mcpPort !== undefined ? applyAdditionalVanessaParameters(withVanessaMcpStartupCompatibility(overlay), [{
            key: 'ДелатьЛогВыполненияСценариевВТекстовыйФайл', value: 'true', valueKind: 'boolean', overrideExisting: true
        }, {
            key: 'ВыводитьВЛогВыполнениеШагов', value: 'true', valueKind: 'boolean', overrideExisting: true
        }, {
            key: 'ИмяФайлаЛогВыполненияСценариев', value: this.toPortablePath(path.join(runtimeRoot, 'logs', `vanessa-mcp-${mcpPort}.log`)), valueKind: 'string', overrideExisting: true
        }]).value : overlay;
        if (mcpPort !== undefined) { await fs.promises.mkdir(path.join(runtimeRoot, 'logs'), { recursive: true }); }
        const runtime = await writeVanessaDebugRuntimeJson(runtimeRoot, name, finalOverlay);
        (this._vanessaDebugRuntimeFiles ??= new Map()).set(runtime.path, runtime);
        return runtime.path;
    }

    public managedVanessaRunLog(port: number): string | undefined { return this._managedVanessaLogsByPort?.get(port)?.logPath; }

    public async attachedVanessaRunLog(endpoint: string): Promise<string | undefined> {
        const workspace = vscode.workspace.workspaceFolders?.[0];
        if (!workspace) { return undefined; }
        const { findManagedVanessaRunLog } = await import('./vanessaControlRunLog.js');
        return findManagedVanessaRunLog(endpoint, this.resolveVanessaRuntimeDirectory(workspace.uri.fsPath));
    }

    private rememberManagedVanessaRunLog(port: number, jsonPath: string, workspaceRoot: string): void {
        const logPath = this.resolveVanessaLogPathFromJson(jsonPath, workspaceRoot);
        if (logPath) { (this._managedVanessaLogsByPort ??= new Map()).set(port, { jsonPath, logPath }); }
    }

    private async releaseVanessaDebugRuntimeJson(runtimePath: string): Promise<void> {
        for (const [port, launch] of this._managedVanessaLogsByPort ?? []) { if (launch.jsonPath === runtimePath) { this._managedVanessaLogsByPort.delete(port); } }
        const runtime = this._vanessaDebugRuntimeFiles?.get(runtimePath);
        this._vanessaDebugRuntimeFiles?.delete(runtimePath);
        await runtime?.dispose().catch(() => undefined);
    }

    private async disposeVanessaDebugRuntimeFiles(): Promise<void> {
        // Detached MCP managers outlive Reload Window. Their startup JSON is also
        // the verifiable reconnect binding, and is removed by the process-exit handler.
        const managed = new Set([...(this._managedVanessaLogsByPort?.values() ?? [])].map(item => item.jsonPath));
        const disposable = [...this._vanessaDebugRuntimeFiles.values()].filter(item => !managed.has(item.path));
        this._vanessaDebugRuntimeFiles.clear();
        await Promise.all(disposable.map(item => item.dispose().catch(() => undefined)));
    }

    private async pickScenarioForVanessaRun(): Promise<void> {
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return;
        }

        this.pruneScenarioBuildArtifactsByCache();
        if (this._scenarioBuildArtifacts.size === 0) {
            kotUi.showWarningMessage(
                this.t('No build artifacts found. Build tests first in current session.')
            );
            return;
        }

        const scenarioKeys = Array.from(this._scenarioBuildArtifacts.keys());
        scenarioKeys.sort((a, b) => {
            const nameA = this._scenarioBuildArtifacts.get(a)?.scenarioName || '';
            const nameB = this._scenarioBuildArtifacts.get(b)?.scenarioName || '';
            const statusA = this._scenarioExecutionStates.get(a)?.status || 'idle';
            const statusB = this._scenarioExecutionStates.get(b)?.status || 'idle';
            const failedA = statusA === 'failed' ? 1 : 0;
            const failedB = statusB === 'failed' ? 1 : 0;
            if (failedA !== failedB) {
                return failedB - failedA;
            }
            return nameA.localeCompare(nameB);
        });

        const quickPickItems: ScenarioArtifactQuickPickItem[] = scenarioKeys.map(scenarioKey => {
            const artifact = this._scenarioBuildArtifacts.get(scenarioKey)!;
            const executionState = this._scenarioExecutionStates.get(scenarioKey);
            const status = executionState?.status || 'idle';
            const stale = this._staleBuiltScenarioNames.has(scenarioKey);
            const modes = [
                artifact?.featurePath ? 'feature' : '',
                artifact?.jsonPath ? 'json' : ''
            ].filter(Boolean).join('/');
            const statusText = status === 'failed'
                ? this.t('Last run failed')
                : (status === 'passed'
                    ? this.t('Last run passed')
                    : (status === 'running'
                        ? this.t('Run in progress')
                        : this.t('Ready to run')));
            const staleSuffix = stale ? ` • ${this.t('Build is stale')}` : '';
            return {
                label: artifact.scenarioName,
                description: `${statusText}${staleSuffix}`,
                detail: modes ? this.t('Artifacts: {0}', modes) : undefined,
                scenarioKey
            };
        });

        const picked = await kotUi.showQuickPick(quickPickItems, {
            title: this.t('Open Vanessa'),
            placeHolder: this.t('Select scenario for Vanessa run session.'),
            matchOnDescription: true,
            matchOnDetail: true,
            ignoreFocusOut: true
        });
        if (!picked) {
            return;
        }

        await this.runScenarioInVanessa(picked.label, picked.scenarioKey);
    }

    public async canAutoStartVanessaManagedControl(): Promise<boolean> {
        const root = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
        if (!root || this._isBuildInProgress) { return false; }
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        const epf = await YamlParametersManager.getInstance(this._context).loadVanessaEpfPath();
        const platforms = config.get<Array<{ clientExePath?: string; path?: string }>>('platforms.catalog') ?? [];
        return !!epf && fs.existsSync(this.resolvePathFromWorkspaceSetting(epf, root)) &&
            platforms.some(platform => !!(platform.clientExePath || platform.path) && fs.existsSync(platform.clientExePath || platform.path!));
    }

    public async openVanessaManagedControl(port: number, background = false): Promise<boolean> {
        return this.openVanessaStandaloneDebug(port, background);
    }

    public async runTestFromSource(source: vscode.Uri): Promise<void> {
        if (path.basename(source.fsPath) === 'scen.feature') { source = (await (await import('./spprScenarioFiles.js')).resolveScenarioSourceUris(source))?.metadataUri ?? source; }
        const original = /\.feature$/iu.test(source.fsPath) ? await this.findSourceForCompiledFeature(source) : undefined;
        if (/\.feature$/iu.test(source.fsPath) && !original) { await this.runStandaloneFeature(source.toString()); return; }
        const scenario = await this.resolveScenarioRuntimeOperationTarget({ uri: (original ?? source).toString() });
        if (scenario) {
            const root = vscode.workspace.getWorkspaceFolder(original ?? source)?.uri;
            if (root) { await this.restoreScenarioBuildArtifactsFromDiskIfNeeded(root); }
            await this.runScenarioInVanessa(scenario.name, getScenarioRuntimeKey(scenario));
        }
    }

    /** Programmatic compilation uses an explicit selection without changing sidebar checkboxes. */
    public async agentSelection(expected?: Record<string, boolean>, changes?: Record<string, boolean>): Promise<Record<string, boolean>> {
        await this.ensureFreshScenarioCatalog();
        const current = await this.getMainScenarioSelectionStates();
        if (!changes) { return current; }
        if (JSON.stringify(current) !== JSON.stringify(expected)) { throw new Error('Test selection changed. Read it again.'); }
        if (Object.entries(changes).some(([key, value]) => !Object.hasOwn(current, key) || typeof value !== 'boolean')) { throw new Error('Choose current main-test IDs and boolean selection values.'); }
        await this.updateMainScenarioSelectionStates(changes);
        await this.refreshFromExternalStateChange({ refreshCache: false });
        return this.getMainScenarioSelectionStates();
    }

    /** Programmatic compilation uses an explicit selection without changing sidebar checkboxes. */
    public async buildAgentSources(sources: readonly vscode.Uri[]): Promise<void> {
        const catalog = await this.ensureFreshScenarioCatalog();
        const keys = sources.map(source => source.toString());
        if (!keys.length || keys.some(key => !catalog.byUri.has(key))) { throw new Error('Select saved SPPR root sources from the project catalog.'); }
        if (!await this._handleRunAssembleScriptTypeScript('false', keys)) { throw new Error('SPPR compilation did not complete successfully. Read the compiler report.'); }
    }

    public get agentBuildBusy(): boolean { return this._isBuildInProgress; }
    public async cancelAgentBuild(): Promise<void> { await this.requestBuildCancellation(); }

    /** Resolve a current exact artifact; a stale map cannot identify a continuation line. */
    public async agentCompiledFeature(source: vscode.Uri, selection?: readonly string[]): Promise<{ filePath: string; text: string; jsonPath?: string; sourceMap: VanessaYamlBuild }> {
        const build = await this.loadVanessaYamlControlBuild(selection);
        if (!build) { throw new Error('Compile SPPR sources before an agent run.'); }
        const resources = await this.getCompiledScenarioResources(source);
        const catalog = await this.ensureFreshScenarioCatalog();
        const scenario = catalog.byUri.get(source.toString());
        const compiled = scenario && resources.get(getScenarioRuntimeKey(scenario));
        if (!compiled?.featureUri) { throw new Error('No compiled feature for this source.'); }
        if (verifyCompilerBuildManifest(build.manifest, build.inputs, build.artifacts.map(item =>
            fingerprintCompilerBuildArtifact(item.worker, item.feature, item.featureContent, item.sourceMap, item.sourceMapContent))) !== 'fresh') {
            throw new Error('Compiler inputs or artifacts changed. Rebuild before an agent run.');
        }
        const filePath = vscode.Uri.parse(compiled.featureUri).fsPath;
        const text = await fs.promises.readFile(filePath, 'utf8');
        const artifact = build.artifacts.find(item => this.normalizeFilePathForComparison(path.join(build.outputRoot, ...item.feature.split('/'))) === this.normalizeFilePathForComparison(filePath));
        if (!artifact || artifact.featureContent !== text) { throw new Error('Compiled feature changed. Rebuild before running.'); }
        return { filePath, text, jsonPath: scenario && this._scenarioBuildArtifacts.get(getScenarioRuntimeKey(scenario))?.jsonPath, sourceMap: build };
    }

    /** Editor runs are partial. Show their progress without reporting a pass for the entire test. */
    public trackVanessaPartialRun(filePath: string, session: VanessaControlSession, log?: string): (passed: boolean) => Promise<void> {
        const target = this.normalizeFilePathForComparison(filePath);
        const artifacts = [...this.getRuntimeArtifacts().values()].filter(item =>
            target && item.featurePath && this.normalizeFilePathForComparison(item.featurePath) === target);
        if (session.busy || artifacts.some(item => this._scenarioExecutionStates.get(item.scenarioKey)?.status === 'running')) {
            return async () => {};
        }
        const finishLog = this.trackVanessaFeatureRun(filePath, log, session);
        if (!artifacts.length) { return finishLog; }
        const { generation, execution: previous } = session.snapshot;
        const states = new Map<ScenarioRuntimeKey, ScenarioExecutionState>();
        for (const { scenarioKey, scenarioName } of artifacts) {
            this.setActiveTrackedRunForScenario(scenarioKey, undefined, { refreshHighlights: false, notifyWebview: false });
            this.clearFailedFeatureStepHighlight(scenarioKey);
            this.clearRunningFeatureStepHighlight(scenarioKey);
            const state: ScenarioExecutionState = { scenarioName, status: 'running', updatedAt: Date.now(),
                message: this.t('Run in progress'), runLogPath: log };
            this._scenarioExecutionStates.set(scenarioKey, state);
            states.set(scenarioKey, state);
        }
        this.sendRunArtifactsStateToWebview();
        let failed = false;
        let pending: NodeJS.Timeout | undefined;
        const subscription = session.onDidChange(snapshot => {
            const run = snapshot.execution;
            if (!run || run === previous || snapshot.generation !== generation || run.external ||
                this.normalizeFilePathForComparison(run.filePath) !== target) { return; }
            failed = run.status === 'failed';
            if (run.status !== 'running') { return; }
            let changed = false;
            for (const [key, state] of states) {
                // Keep the first reported unit for this run. A line and a step with
                // the same number can be far apart in a feature containing tables.
                const line = this._runningFeatureStepHighlights.get(key)?.featureLineNumber ?? run.currentLineNumber;
                if (state.progress || (!state.currentLine && !line && run.progress?.total)) {
                    if (!run.progress?.total || state.progress?.completed === run.progress.completed &&
                        state.progress.total === run.progress.total) { continue; }
                    state.progress = run.progress;
                    changed = true;
                } else if (line && state.currentLine !== line) {
                    state.currentLine = line;
                    changed = true;
                }
            }
            if (changed && !pending) {
                pending = setTimeout(() => { pending = undefined; this.sendRunArtifactsStateToWebview(); }, 100);
            }
        });
        return async passed => {
            subscription.dispose();
            clearTimeout(pending);
            try { await finishLog(passed); }
            finally {
                for (const [key, state] of states) {
                    if (this._scenarioExecutionStates.get(key) !== state) { continue; }
                    if (failed && session.snapshot.generation === generation) {
                        this._scenarioExecutionStates.set(key, { scenarioName: state.scenarioName, status: 'failed',
                            message: this.t('Last run failed'), updatedAt: Date.now(), runLogPath: log });
                    } else { this._scenarioExecutionStates.delete(key); }
                    this.stopLiveRunLogWatcher(key);
                }
                this.sendRunArtifactsStateToWebview();
            }
        };
    }

    /** .45 exposes only the last scenario's results; the existing log supplies confirmed intervening steps. */
    public trackVanessaFeatureRun(filePath: string, sessionRunLogPath?: string, session?: VanessaControlSession): (passed: boolean) => Promise<void> {
        const artifact = [...(this._scenarioBuildArtifacts?.values() ?? []), ...(this._standaloneFeatureArtifacts?.values() ?? [])]
            .find(item => item.featurePath && this.normalizeFilePathForComparison(item.featurePath) === this.normalizeFilePathForComparison(filePath));
        // Artifact VAParams can describe another manager; only follow this attachment's log.
        const log = sessionRunLogPath;
        if (!log) { return async () => {}; }
        const key = artifact?.scenarioKey ?? `mcp:${vscode.Uri.file(filePath).toString()}`;
        const name = artifact?.scenarioName ?? path.basename(filePath, '.feature');
        this.setActiveTrackedRunForScenario(key, undefined, { refreshHighlights: false, notifyWebview: false });
        this._mcpFeatureRuns.add(key);
        this.startFeatureStepTracker(key, name, log, filePath);
        const tracker = this._liveFeatureStepTrackers?.get(key);
        if (tracker) { tracker.session = session; }
        return async passed => {
            try {
                // A timer read may have started before Vanessa wrote its final batch.
                if (tracker?.pendingPoll) { await tracker.pendingPoll; }
                if (this._liveFeatureStepTrackers?.get(key) !== tracker) { return; }
                await this.pollFeatureStepTracker(key);
                if (this._liveFeatureStepTrackers?.get(key) === tracker) {
                    this.finalizeRunningFeatureStepHighlight(key, passed);
                }
            } finally {
                const active = this._liveFeatureStepTrackers?.get(key);
                if (!active || active === tracker) { this._mcpFeatureRuns.delete(key); }
                if (active === tracker) { this.stopFeatureStepTracker(key, { preserveHighlight: true }); }
            }
        };
    }

    private async prepareVanessaInterfaceLanguage(oneCPath: string, startupInfobase: EnsureSharedStartupInfobaseResult): Promise<void> {
        const language = workspaceSettings.getConfiguration('kotTestToolkit').get<string>('runVanessa.interfaceLanguage');
        if (language !== 'ru' && language !== 'en') { return; }
        const { setSharedVanessaInterfaceLanguage } = await loadStartupInfobase();
        await kotUi.withProgress({ location: vscode.ProgressLocation.Notification,
            title: this.t('Set Vanessa interface language') },
            () => setSharedVanessaInterfaceLanguage(this._context, oneCPath, startupInfobase, language));
    }

    private async openVanessaStandaloneDebug(mcpPort?: number, background = false): Promise<boolean> {
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return false;
        }

        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            kotUi.showErrorMessage(this.t('Project folder must be opened.'));
            return false;
        }

        const workspaceRootPath = workspaceFolder.uri.fsPath;
        const debugClients: VanessaDebugClientSelection | null = mcpPort === undefined
            ? await this.resolveVanessaDebugClientsForLaunch() : { mode: 'scenario', clients: [] };
        if (!debugClients) { return false; }
        const { resolveSharedStartupPlatform } = await loadSharedStartupPlatform();
        const selectedPlatform = await resolveSharedStartupPlatform(this.t.bind(this), { interactive: !background && !hasKotInteraction?.() });
        if (!selectedPlatform) {
            return false;
        }

        const oneCPath = selectedPlatform.clientExePath;
        if (!fs.existsSync(oneCPath)) {
            kotUi.showErrorMessage(
                this.t('1C:Enterprise client file not found at path: {0}', oneCPath)
            );
            return false;
        }

        const startupInfobase = await this.ensureSharedStartupInfobaseReady(
            oneCPath,
            this.t('Preparing shared startup infobase for Vanessa...')
        );
        if (!startupInfobase) {
            return false;
        }

        if (mcpPort !== undefined) {
            const { ensureSharedStartupInfobaseMcpReady } = await loadStartupInfobase();
            await kotUi.withProgress({ location: vscode.ProgressLocation.Notification,
                title: this.t('Preparing Vanessa MCP components…') },
                () => ensureSharedStartupInfobaseMcpReady(this._context, oneCPath, startupInfobase));
        }

        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        const vanessaEpfSetting = await YamlParametersManager.getInstance(this._context).loadVanessaEpfPath(workspaceFolder.uri);
        if (!vanessaEpfSetting) {
            kotUi.showErrorMessage(
                this.t('Path to Vanessa Automation EPF is not specified in settings.'),
                this.t('Open Settings')
            ).then(selection => {
                if (selection === this.t('Open Settings')) {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'kotTestToolkit.runVanessa.vanessaEpfPath');
                }
            });
            return false;
        }
        const vanessaEpfPath = this.resolvePathFromWorkspaceSetting(vanessaEpfSetting, workspaceRootPath);
        if (!fs.existsSync(vanessaEpfPath)) {
            kotUi.showErrorMessage(
                this.t('Vanessa Automation EPF file not found at path: {0}', vanessaEpfPath),
                this.t('Open Settings')
            ).then(selection => {
                if (selection === this.t('Open Settings')) {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'kotTestToolkit.runVanessa.vanessaEpfPath');
                }
            });
            return false;
        }

        const launchOverlay = await this.loadVanessaLaunchOverlayParameters();
        let launchJson: JsonValue = applyAdditionalVanessaParameters({}, launchOverlay.additionalParameters).value;
        launchJson = applyGlobalVanessaVariables(launchJson, launchOverlay.globalVariables).value;
        const launchJsonPath = await this.writeVanessaManualDebugJson(launchJson, debugClients, 'general_debug', workspaceRootPath, mcpPort);

        const vaCommandParts = [
            'ShowMainForm',
            'QuietInstallVanessaExt',
            `VAParams=${launchJsonPath}`,
            'WithoutSendingStatistics',
            'UseEditor'
        ];
        const vaCommand = `${(mcpPort === undefined ? vaCommandParts : managedVanessaCommandParts(vaCommandParts, mcpPort)).join(';')};`;
        const args = [
            ...this.buildStartupParams(startupInfobase.infobaseDirectory, startupInfobase.authentication),
            '/Execute',
            vanessaEpfPath,
            '/C',
            vaCommand,
            '/TESTMANAGER'
        ];

        const outputChannel = this.getRunOutputChannel();
        outputChannel.clear();
        if (this.shouldShowVanessaOutputPanel()) {
            outputChannel.show(true);
        }
        this.outputInfo(outputChannel, this.t('Opening Vanessa Automation standalone debug session...'));
        this.outputAdvanced(outputChannel, this.t('Vanessa EPF path: {0}', vanessaEpfPath));
        this.outputAdvanced(outputChannel, this.t('Vanessa JSON run settings: {0}', launchJsonPath));
        this.outputAdvanced(outputChannel, this.t('Using startup infobase path for this run: {0}', startupInfobase.infobaseDirectory));

        let started = false;
        try {
            await this.prepareVanessaInterfaceLanguage(oneCPath, startupInfobase);
            await this.execute1CProcessDetached(
                oneCPath,
                args,
                workspaceRootPath,
                'Vanessa Automation Manual (standalone)',
                outputChannel,
                () => { void this.releaseVanessaDebugRuntimeJson(launchJsonPath); }
            );
            started = true;
            if (mcpPort !== undefined) { this.rememberManagedVanessaRunLog(mcpPort, launchJsonPath, workspaceRootPath); }
            kotUi.showInformationMessage(this.t('Vanessa standalone debug session started.'));
            this.outputInfo(outputChannel, this.t('Vanessa standalone debug session started.'));
        } catch (error: any) {
            const errorMessage = error?.message || String(error);
            this.outputError(
                outputChannel,
                this.t('Failed to open Vanessa standalone debug session: {0}', errorMessage),
                error
            );
            kotUi.showErrorMessage(
                this.t('Failed to open Vanessa standalone debug session: {0}', errorMessage)
            );
        } finally {
            if (!started) { await this.releaseVanessaDebugRuntimeJson(launchJsonPath); }
        }
        return started;
    }

    private compiledScenarioFileItem(itemId: string): StepLibraryItem | null {
        const artifact = this._scenarioBuildArtifacts.get(itemId);
        const resources = artifact?.featurePath
            ? compiledScenarioResourcesFromFeaturePath(artifact.featurePath)
            : null;
        if (!artifact || !resources) {
            return null;
        }
        return Object.freeze({
            id: itemId,
            definitionId: itemId,
            familyId: itemId,
            kind: 'mainScenario',
            sourceGroup: 'main',
            template: artifact.scenarioName,
            displayText: artifact.scenarioName,
            categoryPath: Object.freeze([]),
            parameters: Object.freeze([]),
            sourceLabel: artifact.sourceUri.fsPath,
            navigable: true,
            insertable: false,
            hasScenarioFiles: true,
            compiledFeatureUri: resources.featureUri,
            scenarioFilesRootUri: resources.filesRootUri,
            scenarioKey: itemId,
            searchText: artifact.scenarioName.toLocaleLowerCase()
        });
    }

    private async buildScenarioAttachmentSearchPaths(): Promise<Readonly<Record<string, readonly string[]>>> {
        const service = this._scenarioFilesService;
        if (!service) {
            return Object.freeze({});
        }
        const entries = await mapWithConcurrencyLimit(this.getMainScenariosFromCatalog(), 4, async scenario => {
            const scenarioKey = getScenarioRuntimeKey(scenario);
            const compiled = this.compiledScenarioFileItem(scenarioKey);
            const item: StepLibraryItem = {
                ...(compiled ?? {
                    id: scenarioKey,
                    definitionId: scenarioKey,
                    familyId: scenarioKey,
                    kind: scenario.kind === 'process' ? 'process' : 'mainScenario',
                    sourceGroup: scenario.kind === 'process' ? 'process' : 'main',
                    template: scenario.name,
                    displayText: scenario.name,
                    categoryPath: [],
                    parameters: [],
                    sourceLabel: scenario.relativePath,
                    navigable: true,
                    insertable: false,
                    searchText: scenario.name.toLocaleLowerCase()
                }),
                capturedLocation: {
                    uri: scenario.yamlFileUri.toString(),
                    range: {
                        start: { line: 0, character: 0 },
                        end: { line: 0, character: 0 }
                    }
                }
            };
            const paths = await service.listAttachmentPaths(item).catch(() => Object.freeze([]));
            return [scenarioKey, paths] as const;
        }, { yieldEvery: 1, yieldControl: yieldBackgroundWork });
        return Object.freeze(Object.fromEntries(entries));
    }

    private async sendScenarioAttachmentSearchPathsToWebview(): Promise<void> {
        const webview = this._view?.webview;
        const generation = ++this._scenarioAttachmentSearchGeneration;
        if (!webview) {
            return;
        }
        const attachmentPathsByScenario = await this.buildScenarioAttachmentSearchPaths();
        if (generation !== this._scenarioAttachmentSearchGeneration || webview !== this._view?.webview) {
            return;
        }
        this._scenarioAttachmentSearchPaths = attachmentPathsByScenario;
        await webview.postMessage({ command: 'updateScenarioAttachmentSearchPaths', attachmentPathsByScenario });
    }

    private async resolveCompiledScenarioFileItem(itemId: string): Promise<StepLibraryItem | null> {
        const currentItem = this.compiledScenarioFileItem(itemId);
        if (currentItem) {
            return currentItem;
        }

        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!workspaceRootUri) {
            return null;
        }
        await this.ensureFreshScenarioCatalog();
        await this.refreshScenarioBuildArtifactsFromDisk(workspaceRootUri);
        this.sendRunArtifactsStateToWebview();
        return this.compiledScenarioFileItem(itemId);
    }

    private async handleScenarioFilesMessage(message: ScenarioFilesMessage): Promise<void> {
        const service = this._scenarioFilesService;
        if (!service) {
            return;
        }
        if (message.command === 'appendScenarioFileChunk') {
            if (!this._scenarioFileTransfers.has(message.transferId)) {
                return;
            }
            try {
                const nextOffset = await service.appendTransferChunk(
                    message.transferId,
                    message.offset,
                    message.base64
                );
                await this._view?.webview.postMessage({
                    command: 'scenarioFileChunkAccepted',
                    transferId: message.transferId,
                    nextOffset
                });
            } catch (error) {
                this._scenarioFileTransfers.delete(message.transferId);
                await this.postScenarioFileFailure(error, { transferId: message.transferId });
            }
            return;
        }
        if (message.command === 'completeScenarioFileTransfer') {
            const transfer = this._scenarioFileTransfers.get(message.transferId);
            if (!transfer) {
                return;
            }
            try {
                await service.completeTransfer(message.transferId);
                this._scenarioFileTransfers.delete(message.transferId);
                await this._view?.webview.postMessage({
                    command: 'scenarioFileTransferCompleted',
                    transferId: message.transferId,
                    itemId: transfer.itemId
                });
                await this._view?.webview.postMessage({
                    command: 'scenarioFileInvalidated',
                    itemId: transfer.itemId
                });
            } catch (error) {
                this._scenarioFileTransfers.delete(message.transferId);
                await this.postScenarioFileFailure(error, { transferId: message.transferId });
            }
            return;
        }
        if (message.command === 'cancelScenarioFileTransfer') {
            if (this._scenarioFileTransfers.delete(message.transferId)) {
                await service.cancelTransfer(message.transferId);
            }
            return;
        }

        const item = await this.resolveCompiledScenarioFileItem(message.itemId);
        if (!item) {
            if (message.command === 'listScenarioFiles') {
                await this.postScenarioFileFailure(new Error('Unknown compiled scenario.'), {
                    requestId: message.requestId
                });
            } else if (message.command === 'prepareScenarioFileDrop') {
                await this.postScenarioFileFailure(new Error('Unknown compiled scenario.'), {
                    dropId: message.dropId
                });
            }
            return;
        }

        try {
            switch (message.command) {
                case 'listScenarioFiles': {
                    const nodes = await service.listChildren(item, message.relativePath);
                    await this._view?.webview.postMessage({
                        command: 'scenarioFileChildren',
                        requestId: message.requestId,
                        itemId: item.id,
                        relativePath: message.relativePath,
                        nodes
                    });
                    return;
                }
                case 'setScenarioFilesExpanded': {
                    this._scenarioFileWatches.get(item.id)?.dispose();
                    this._scenarioFileWatches.delete(item.id);
                    if (message.expanded) {
                        this._scenarioFileWatches.set(item.id, service.watch(item, event => {
                            void this._view?.webview.postMessage({
                                command: 'scenarioFileInvalidated',
                                itemId: event.itemId
                            });
                        }));
                    }
                    return;
                }
                case 'openScenarioFile': {
                    const succeeded = await service.openExternal(item, message.relativePath);
                    await this._view?.webview.postMessage({
                        command: 'scenarioFileActionResult',
                        action: 'open',
                        itemId: item.id,
                        relativePath: message.relativePath,
                        succeeded
                    });
                    return;
                }
                case 'compareScenarioMxl': {
                    await service.compareMxl(item, message.relativePath, message.action);
                    return;
                }
                case 'revealScenarioFile': {
                    const succeeded = await service.revealInOs(item, message.relativePath);
                    await this._view?.webview.postMessage({
                        command: 'scenarioFileActionResult',
                        action: 'reveal',
                        itemId: item.id,
                        relativePath: message.relativePath,
                        succeeded
                    });
                    return;
                }
                case 'prepareScenarioFileDrop': {
                    const plan = await service.prepareDrop(
                        item,
                        message.targetRelativePath,
                        message.entries
                    );
                    for (const file of plan.files) {
                        this._scenarioFileTransfers.set(file.transferId, {
                            itemId: item.id,
                            targetRelativePath: message.targetRelativePath
                        });
                    }
                    await this._view?.webview.postMessage({
                        command: 'scenarioFileDropPrepared',
                        dropId: message.dropId,
                        itemId: item.id,
                        files: plan.files,
                        skipped: plan.skipped
                    });
                    return;
                }
                case 'openCompiledScenarioFeature': {
                    const succeeded = await service.openCompiledFeature(item);
                    await this._view?.webview.postMessage({
                        command: 'scenarioFileActionResult',
                        action: 'openFeature',
                        itemId: item.id,
                        succeeded
                    });
                    return;
                }
            }
        } catch (error) {
            await this.postScenarioFileFailure(error, {
                ...(message.command === 'listScenarioFiles'
                    ? { requestId: message.requestId }
                    : {}),
                ...(message.command === 'prepareScenarioFileDrop'
                    ? { dropId: message.dropId }
                    : {})
            });
        }
    }

    private async postScenarioFileFailure(
        error: unknown,
        ids: { readonly transferId?: string; readonly requestId?: string; readonly dropId?: string }
    ): Promise<void> {
        await this._view?.webview.postMessage({
            command: 'scenarioFileTransferFailed',
            ...ids,
            message: error instanceof Error ? error.message : String(error)
        });
    }

    private disposeScenarioFileUiState(): void {
        for (const watch of this._scenarioFileWatches.values()) {
            watch.dispose();
        }
        this._scenarioFileWatches.clear();
        const service = this._scenarioFilesService;
        for (const transferId of this._scenarioFileTransfers.keys()) {
            void service?.cancelTransfer(transferId);
        }
        this._scenarioFileTransfers.clear();
    }


    public async resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        _token: vscode.CancellationToken,
    ) {
        console.log("[PhaseSwitcherProvider] Resolving webview view...");
        this._view = webviewView;
        this._standaloneFeatureController?.dispose();
        if (this._standaloneFeatureService) {
            this._standaloneFeatureController = new StandaloneFeatureController(
                this._context, this._standaloneFeatureService, webviewView.webview,
                this.getStandaloneFeatureControllerOptions()
            );
            this._standaloneFeatureController.setVisible(webviewView.visible);
        }
        this._vanessaRuntimeLogMonitorEnabled = true;
        this.startVanessaRuntimeLogMonitor();

        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        const parameters = YamlParametersManager.getInstance(this._context);
        let driveModesSave = Promise.resolve();
        const profileListener = parameters.onDidChangeActiveProfile(async change => {
            if (!webviewView.visible || !workspaceSettings.getConfiguration('kotTestToolkit').get<boolean>('assembleScript.showDriveFeatures', false)) { return; }
            const profile = await parameters.loadActiveProfileSnapshot();
            if (profile.id !== change.newProfileId) { return; }
            await webviewView.webview.postMessage({ command: 'updateDriveModes', profileId: profile.id,
                modes: getDriveLaunchModes(profile.globalVanessaVariables) });
        });
        webviewView.onDidDispose(() => profileListener.dispose());

        webviewView.webview.options = {
            enableScripts: true,
            localResourceRoots: [
                vscode.Uri.joinPath(this._extensionUri, 'media'),
                vscode.Uri.joinPath(this._extensionUri, 'node_modules')
            ]
        };

        await this.loadLocalizationBundleIfNeeded();
        const nonce = getNonce();
        const styleUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'phaseSwitcher.css'));
        const sidebarStylesUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'kotSidebar.css'));
        const protocolScriptUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'phaseSwitcherProtocol.js'));
        const scenarioFilesProtocolScriptUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'scenarioFilesProtocol.js'));
        const scriptUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'phaseSwitcher.js'));
        const standaloneStylesUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'standaloneFeatures.css'));
        const standaloneScriptUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'standaloneFeatures.js'));
        const vanessaLogoUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'vanessa-automation.svg'));
        const htmlTemplateUri = vscode.Uri.joinPath(this._extensionUri, 'media', 'phaseSwitcher.html');
        const codiconsUri = webviewView.webview.asWebviewUri(vscode.Uri.joinPath(this._extensionUri, 'media', 'codicon.css'));

        try {
            const htmlBytes = await vscode.workspace.fs.readFile(htmlTemplateUri);
            let htmlContent = Buffer.from(htmlBytes).toString('utf-8');
            htmlContent = htmlContent.replace(/\$\{nonce\}/g, nonce);
            htmlContent = htmlContent.replace('${stylesUri}', styleUri.toString());
            htmlContent = htmlContent.replace('${sidebarStylesUri}', sidebarStylesUri.toString());
            htmlContent = htmlContent.replace('${protocolScriptUri}', protocolScriptUri.toString());
            htmlContent = htmlContent.replace('${scenarioFilesProtocolScriptUri}', scenarioFilesProtocolScriptUri.toString());
            htmlContent = htmlContent.replace('${scriptUri}', scriptUri.toString());
            htmlContent = htmlContent.replace('${standaloneStylesUri}', standaloneStylesUri.toString());
            htmlContent = htmlContent.replace('${standaloneScriptUri}', standaloneScriptUri.toString());
            htmlContent = htmlContent.replace('${standaloneFeatureLabels}', JSON.stringify(getStandaloneFeatureLabels(message => this.t(message))));
            htmlContent = htmlContent.replace('${vanessaLogoUri}', vanessaLogoUri.toString());
            htmlContent = htmlContent.replace('${codiconsUri}', codiconsUri.toString());
            htmlContent = htmlContent.replace(/\$\{webview.cspSource\}/g, webviewView.webview.cspSource);

            const langOverride = this._langOverride;
            const effectiveLang = langOverride === 'System' ? (vscode.env.language || 'English') : langOverride;
            const localeHtmlLang = effectiveLang.split('-')[0];
            const extDisplayName = this.t('KOT for 1C');
            const loc = {
                ungrouped: this.t('Ungrouped'),
                createMainScenario: this.t('Main scenario'),
                createProcess: this.t('Main process'),
                createScenarioOrProcessTitle: this.t('Create scenario or process'),
                editProcessSteps: this.t('Edit process steps'),
                addProcessSteps: this.t('Add process steps'),
                openBuildReport: this.t('Open build report'),
                compiledTestsInPhase: this.t('Compiled tests in group: {0} of {1}'),
                compiledTestAvailable: this.t('Compiled test available'),
                scenarioSearchPlaceholder: this.t('Search main scenario'),
                scenarioSearchTitle: this.t('Search main scenarios and focus match in list'),
                scenarioSearchClearTitle: this.t('Clear scenario search'),
                filters: this.t('Filters'),
                allTests: this.t('All tests'),
                builtTests: this.t('Built tests'),
                runningTests: this.t('Running tests'),
                highlightRelated: this.t('Highlight related scenarios'),
                onlyRelated: this.t('Show only related scenarios'),
                loadingPhasesAndTests: this.t('Loading groups and tests...'),
                statusInit: this.t('Status: Initializing...'),
                accountingMode: this.t('Accounting mode'),
                buildTests: this.t('Compile'),
                buildOptionsTitle: this.t('Build options'),
                featureOnlyRunUnavailable: this.t('This build contains feature files only. Enable CreateJson or configure a Vanessa command template to run it.'),
                sharedFeatureRun: this.t('Runs all scenarios in this feature: {0}'),
                profile: this.t('Profile'),
                selectProfile: this.t('Select profile'),
                cancelBuild: this.t('Cancel build'),
                cancelBuildTitle: this.t('Cancel running build'),
                recordGLSelectTitle: this.t('Record GL Accounts (0=No, 1=Yes, 2=Templates)'),
                driveTradeMode: this.t('Drive mode'),
                driveProduction: this.t('Production'),
                driveSalesServices: this.t('Sales & Services'),
                collapsePhaseTitle: this.t('Collapse group'),
                dragToReorder: this.t('Drag to reorder'),
                expandPhaseTitle: this.t('Expand group'),
                toggleAllInPhaseTitle: this.t('Toggle all tests in this group'),
                noTestsInPhase: this.t('No tests in this group.'),
                noPhasesToDisplay: this.t('No groups to display.'),
                checkboxDataError: this.t('Checkbox data error'),
                errorLoadingTests: this.t('Error loading tests.'),
                phaseSwitcherDisabled: this.t('Test Manager is disabled in settings.'),
                errorWithDetails: this.t('Error: {0}', '{0}'),
                openScenarioFileTitle: this.t('Open scenario file {0}', '{0}'),
                openFeatureProperties: this.t('Open compiled feature properties'),
                revealFeatureFolder: this.t('Open feature folder'),
                loadFeatureInVanessa: this.t('Load feature in Vanessa'),
                deleteFeature: this.t('Delete feature'),
                featureScenarios: this.t('Feature scenarios'),
                noFeatureScenarios: this.t('No scenarios in this feature.'),
                runWholeCompiledFeature: this.t('Run all scenarios in this compiled feature'),
                runFeatureScenario: this.t('Run scenario from the start'),
                runCompiledFeatureTitle: this.t('Run all scenarios in this compiled feature'),
                compiledFeatureLabel: this.t('Compiled SPPR feature'),
                runVanessaTopTitle: this.t('Connect Vanessa'),
                vanessaConnectionSettings: this.t('Connection settings'),
                vanessaControlsTitle: this.t('Control Vanessa'),
                vanessaConnecting: this.t('Connecting…'),
                runScenarioJsonTitle: this.t('Run scenario in Vanessa Automation by json: {0}', '{0}'),
                runScenarioStaleSuffix: this.t('Build is stale'),
                runScenarioRunningSuffix: this.t('Run in progress'),
                runScenarioPassedSuffix: this.t('Last run passed'),
                runScenarioFailedSuffix: this.t('Last run failed'),
                runScenarioNoArtifacts: this.t('No build artifacts found. Build tests first in current session.'),
                runScenarioOpenFailedStepTitle: this.t('Open failed step in feature: {0}', '{0}'),
                runScenarioOpenRunLogFile: this.t('Open run log file'),
                runScenarioOpenRunLogFileHint: this.t('Open run log file in editor for this scenario.'),
                runScenarioOpenRunLogFileUnavailable: this.t('Run log file path is not available for this scenario.'),
                runScenarioSelectedLog: this.t('Log: {0}', '{0}'),
                runScenarioTrackedSourceSuffix: this.t('Tracked log'),
                runScenarioWatchLiveOutput: this.t('Watch live log output'),
                runScenarioWatchLiveOutputHint: this.t('Open live run log output panel for this scenario.'),
                runScenarioWatchLiveOutputUnavailable: this.t('Scenario is not running. Live log output is unavailable.'),
                runScenarioModeAutomatic: this.t('Run test (auto close)'),
                runScenarioModeAutomaticHint: this.t('Runs scenario with StartFeaturePlayer and waits for completion.'),
                runScenarioModeOpenFeature: this.t('Open feature in editor'),
                runScenarioModeOpenFeatureHint: this.t('Opens built feature file for this scenario in editor.'),
                runScenarioNoFeatureArtifact: this.t('Feature artifact is not available for this scenario.'),
                openScenarioJsonMenuTitle: this.t('Open JSON'),
                openScenarioBuiltJsonTitle: this.t('Open built JSON'),
                openScenarioBuiltJsonHint: this.t('Open original JSON artifact produced by SPPR for this scenario.'),
                openScenarioBuiltJsonUnavailable: this.t('Built JSON artifact is not available for this scenario.'),
                openScenarioCombinedJsonTitle: this.t('Open combined JSON'),
                openScenarioCombinedJsonHint: this.t('Open combined JSON artifact with Additional VA params and GlobalVars applied.'),
                openScenarioCombinedJsonUnavailable: this.t('Combined JSON artifact is not available for this scenario.'),
                statusLoadingShort: this.t('Loading...'),
                statusRequestingData: this.t('Requesting data...'),
                statusStartingAssembly: this.t('Starting assembly...'),
                statusBuildingInProgress: this.t('Building tests in progress...'),
                statusCancellingScenarioRepair: this.t('Cancelling scenario repair...'),
                statusCancellingBuild: this.t('Cancelling build...'),
                selectVisible: this.t('Select visible'),
                of: this.t('of'),
                selected: this.t('selected'),
                clearSelection: this.t('Clear'),
                openScenarioTitle: this.t('Open scenario'),
                files: this.t('Files'),
                compiledFiles: this.t('Compiled files'),
                vanessaSettings: this.t('Vanessa settings'),
                openExternally: this.t('Open externally'),
                selectMxlForComparison: this.t('Select for MXL comparison'),
                compareMxlWithSelected: this.t('Compare MXL with selected'),
                compareMxlWithFile: this.t('Compare MXL…'),
                showInFileManager: this.t('Show in Finder / Explorer'),
                resourceActionFailed: this.t('The resource action could not be completed.'),
                emptyDirectory: this.t('Empty directory'),
                openTestSettingsTitle: this.t('Open run settings'),
                applyBuiltVanessaSettings: this.t('Apply built test settings to Vanessa…'),
                openScenarioProperties: this.t('Open test properties'),
                changeScenarioGroup: this.t('Change group'),
                configureVanessaDebugClients: this.t('Configure debug clients'),
                renameGroupTitle: this.t('Rename group'),
                createGroup: this.t('New group'),
                renameScenarioTitle: this.t('Rename scenario'),
                renameProcessTitle: this.t('Rename process'),
                mainScenariosSection: this.t('SPPR main scenarios'),
                processesSection: this.t('SPPR processes'),
                noMainScenarios: this.t('No main scenarios.'),
                noProcesses: this.t('No processes.'),
                deleteMainScenarioTitle: this.t('Delete main scenario'),
                deleteProcessTitle: this.t('Delete process'),
                openYamlParametersManagerTitle: this.t('Open Compilation and run parameters'),
                yamlParameters: this.t('SPPR compilation parameters')
            };

            htmlContent = htmlContent.replace('${localeHtmlLang}', localeHtmlLang);
            htmlContent = htmlContent.replace('${extDisplayName}', extDisplayName);
            for (const [k, v] of Object.entries(loc)) {
                htmlContent = htmlContent.replace(new RegExp(`\\$\\{loc\\.${k}\\}`, 'g'), v);
            }
            htmlContent = htmlContent.replace('${webviewLoc}', JSON.stringify(loc));
            webviewView.webview.html = htmlContent;
            console.log("[PhaseSwitcherProvider] HTML content set from template.");
        } catch (err: any) {
            console.error('[PhaseSwitcher] Error loading interface:', err);
            webviewView.webview.html = `<body>${this.t('Error loading interface: {0}', err.message || err)}</body>`;
        }

        webviewView.webview.onDidReceiveMessage(async message => {
            if (await this._standaloneFeatureController?.handleMessage(message)) { return; }
            const scenarioFilesMessage = parseScenarioFilesMessage(message);
            if (scenarioFilesMessage) {
                await this.handleScenarioFilesMessage(scenarioFilesMessage);
                return;
            }
            const runtimeTargetFromMessage = (): ScenarioRuntimeTarget => ({
                key: typeof message.key === 'string' && message.key.trim() ? message.key.trim() : undefined,
                name: typeof message.name === 'string' && message.name.trim() ? message.name.trim() : undefined,
                uri: typeof message.uri === 'string' && message.uri.trim() ? message.uri.trim() : undefined
            });
            switch (message.command) {
                case 'testManagerFilter': {
                    const command = new Map([
                        ['all', 'kotTestToolkit.setTestManagerStatusFilterAll'],
                        ['built', 'kotTestToolkit.setTestManagerStatusFilterBuilt'],
                        ['running', 'kotTestToolkit.setTestManagerStatusFilterRunning'],
                        ['highlight', 'kotTestToolkit.toggleTestManagerRelationshipHighlight'],
                        ['related', 'kotTestToolkit.toggleTestManagerRelationshipFilter']
                    ]).get(message.filter);
                    if (command) { await vscode.commands.executeCommand(command); }
                    break;
                }
                case 'compiledFeatureAction': {
                    const { parseTestManagerFeatureRequest, runTestManagerFeatureAction } = await import('./testManagerFeatureActions.js');
                    const request = parseTestManagerFeatureRequest(message);
                    if (!request || typeof message.itemId !== 'string') { return; }
                    const itemId = message.itemId;
                    const requestId = typeof message.requestId === 'string' ? message.requestId : undefined;
                    try {
                        const item = await this.resolveCompiledScenarioFileItem(itemId);
                        const file = item?.compiledFeatureUri ? vscode.Uri.parse(item.compiledFeatureUri, true) : undefined;
                        const artifact = this._scenarioBuildArtifacts.get(itemId);
                        if (!file || !artifact) { throw new Error(this.t('The feature changed. Run the action again.')); }
                        const matchesFile = (other: ScenarioBuildArtifact) => !!other.featurePath &&
                            this.normalizeFilePathForComparison(other.featurePath) === this.normalizeFilePathForComparison(file.fsPath);
                        const isCurrent = () => this._scenarioBuildArtifacts.get(itemId) === artifact && matchesFile(artifact) &&
                            (request.action !== 'deleteFeature' || !this._isBuildInProgress && ![...this._scenarioBuildArtifacts.values()]
                                .some(other => matchesFile(other) && this.isScenarioRunInProgress(other.scenarioName, other.scenarioKey)));
                        const result = await runTestManagerFeatureAction(file, request, isCurrent);
                        if (result && 'scenarios' in result) {
                            await webviewView.webview.postMessage({ command: 'compiledFeatureScenarios', itemId, requestId, ...result });
                        } else if (result?.deleted) {
                            for (const [key, other] of this._scenarioBuildArtifacts) {
                                if (matchesFile(other)) {
                                    this.disposeScenarioRuntimeKey(key);
                                }
                            }
                            this.sendRunArtifactsStateToWebview();
                        }
                    } catch (error) {
                        if (requestId) { await this.postScenarioFileFailure(error, { requestId }); }
                        else {
                            await webviewView.webview.postMessage({ command: 'scenarioFileInvalidated', itemId });
                            void kotUi.showErrorMessage(error instanceof Error ? error.message : String(error));
                        }
                    }
                    return;
                }
                case 'openCompiledFeatureProperties': {
                    if (typeof message.itemId !== 'string') { return; }
                    const item = await this.resolveCompiledScenarioFileItem(message.itemId);
                    if (item?.compiledFeatureUri) { await vscode.commands.executeCommand('kotTestToolkit.openScenarioEditor', vscode.Uri.parse(item.compiledFeatureUri, true)); }
                    return;
                }
                case 'updateScenarioSelectionStates':
                    if (!message.data || typeof message.data !== 'object') {
                        return;
                    }
                    await this.updateMainScenarioSelectionStates(message.data as Record<string, boolean>);
                    return;
                case 'getInitialState': 
                    await this._sendInitialState(webviewView.webview);
                    return;
                case 'log':
                    if (this.isAdvancedOutputLoggingEnabled()) { console.log(message.text); }
                    return;
                case 'runAssembleScript':
                    const params = message.params || {};
                    const recordGL = typeof params.recordGL === 'string' ? params.recordGL : 'No';
                    await driveModesSave;
                    await this._handleRunAssembleScriptTypeScript(recordGL);
                    return;
                case 'setDriveMode': {
                    const { profileId, mode, value } = message;
                    if (typeof profileId !== 'string' || typeof value !== 'string' ||
                        !workspaceSettings.getConfiguration('kotTestToolkit').get<boolean>('assembleScript.showDriveFeatures', false)) { return; }
                    const modes = mode === 'accounting' && /^[012]$/u.test(value) ? { accounting: value }
                        : mode === 'trade' && (value === 'Yes' || value === 'No') ? { trade: value } as const : undefined;
                    if (!modes) { return; }
                    driveModesSave = driveModesSave.then(async () => {
                        await parameters.saveDriveLaunchVariables(profileId, modes);
                    }).catch(async error => {
                        void kotUi.showErrorMessage(error instanceof Error ? error.message : String(error));
                        await this._sendInitialState(webviewView.webview);
                    });
                    return;
                }
                case 'setYamlParametersProfile':
                    if (typeof message.profileId === 'string' && message.profileId.trim().length > 0) {
                        const { YamlParametersManager } = await import('./yamlParametersManager.js');
                        const yamlParametersManager = YamlParametersManager.getInstance(this._context);
                        const changed = await yamlParametersManager.setActiveProfile(message.profileId.trim());
                        if (changed) {
                            await this._sendInitialState(webviewView.webview);
                        }
                    }
                    return;
                case 'cancelAssembleScript':
                    await this.requestBuildCancellation();
                    return;
                case 'configureVanessaDebugClients':
                    await this.configureVanessaDebugClients();
                    return;
                case 'openScenarioProperties': {
                    const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                    if (scenarioInfo && scenarioInfo.yamlFileUri.scheme === 'file') {
                        await vscode.commands.executeCommand('kotTestToolkit.openScenarioEditor', scenarioInfo.yamlFileUri);
                    }
                    return;
                }
                case 'openScenario':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (!scenarioInfo) {
                            return;
                        }

                        try {
                            const source = scenarioInfo.yamlFileUri;
                            const pair = path.basename(source.fsPath) === 'meta.yaml'
                                ? await (await import('./spprScenarioFiles.js')).resolveScenarioSourceUris(source) : undefined;
                            const doc = await vscode.workspace.openTextDocument(pair?.scriptUri ?? source);
                            await vscode.window.showTextDocument(doc, { preview: false });
                        } catch (error: any) {
                            console.error(`[PhaseSwitcherProvider] Error opening scenario file: ${error.message || error}`);
                            kotUi.showErrorMessage(this.t('Failed to open scenario file: {0}', error.message || error));
                        }
                    }
                    return;
                case 'runScenarioInVanessa':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.runScenarioInVanessa(scenarioInfo.name, getScenarioRuntimeKey(scenarioInfo));
                        }
                    }
                    return;
                case 'applyBuiltVanessaSettings': {
                    if (message.variant !== undefined && message.variant !== 'original' && message.variant !== 'combined') { return; }
                    if (this._isBuildInProgress) { throw new Error(this.t('Please wait for the current build to finish.')); }
                    const scenario = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                    if (scenario) {
                        const root = vscode.workspace.getWorkspaceFolder(scenario.yamlFileUri)?.uri;
                        if (root) { await this.restoreScenarioBuildArtifactsFromDiskIfNeeded(root); }
                        const artifact = this.getScenarioBuildArtifact(scenario.name, getScenarioRuntimeKey(scenario));
                        if (!artifact) { throw new Error(this.t('The test has no Vanessa launch JSON. Build it or choose launch settings first.')); }
                        const { settings, isCurrent, filePath } = await this.readBuiltVanessaSettings(scenario.name, artifact,
                            message.variant, typeof message.expectedJsonPath === 'string' ? message.expectedJsonPath : undefined);
                        await this._applyBuiltVanessaSettings?.(settings, isCurrent, filePath);
                    }
                    return;
                }
                case 'openRunScenarioLog':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.openRunScenarioLog(scenarioInfo.name, getScenarioRuntimeKey(scenarioInfo));
                        }
                    }
                    return;
                case 'openScenarioRunStepInFeature':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.openScenarioRunStepInFeature(scenarioInfo.name, getScenarioRuntimeKey(scenarioInfo));
                        }
                    }
                    return;
                case 'watchRunScenarioLog':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.openLiveRunLog(scenarioInfo.name, getScenarioRuntimeKey(scenarioInfo));
                        }
                    }
                    return;
                case 'openScenarioFeatureInEditor':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.openScenarioFeatureInEditor(scenarioInfo.name, getScenarioRuntimeKey(scenarioInfo));
                        }
                    }
                    return;
                case 'openScenarioJsonArtifactInEditor':
                    if (typeof message.name === 'string'
                        && message.name.trim().length > 0
                        && (message.variant === 'original' || message.variant === 'combined')) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.openScenarioJsonArtifactInEditor(
                                scenarioInfo.name,
                                message.variant,
                                getScenarioRuntimeKey(scenarioInfo),
                                typeof message.expectedJsonPath === 'string' ? message.expectedJsonPath : undefined
                            );
                        }
                    }
                    return;
                case 'renameGroup':
                    if (typeof message.groupName === 'string' && message.groupName.trim().length > 0) {
                        await this.renameGroup(message.groupName.trim(), typeof message.groupId === 'string' ? message.groupId : undefined);
                    }
                    return;
                case 'changeScenarioGroup': {
                    const target = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                    if (target) { await this.changeScenarioGroup(target.yamlFileUri); }
                    return;
                }
                case 'createScenarioGroup':
                    if (message.kind === 'main' || message.kind === 'process') { await this.createScenarioGroup(message.kind); }
                    return;
                case 'reorderProjectLibrary':
                    await this.reorderProjectLibrary(message);
                    return;
                case 'renameScenario':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.renameScenario({
                                name: scenarioInfo.name,
                                uri: getScenarioRuntimeKey(scenarioInfo)
                            });
                        }
                    }
                    return;
                case 'openMainScenarioTestSettings':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.openMainScenarioTestSettings({
                                name: scenarioInfo.name,
                                uri: getScenarioRuntimeKey(scenarioInfo)
                            });
                        }
                    }
                    return;
                case 'deleteMainScenario':
                    if (typeof message.name === 'string' && message.name.trim().length > 0) {
                        const scenarioInfo = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                        if (scenarioInfo) {
                            await this.deleteMainScenario({
                                name: scenarioInfo.name,
                                uri: getScenarioRuntimeKey(scenarioInfo)
                            });
                        }
                    }
                    return;
                case 'openVanessa':
                    await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.connect');
                    return;
                case 'vanessaConnectionSettings':
                    await vscode.commands.executeCommand('kotTestToolkit.vanessaControl.connectionSettings');
                    return;
                case 'vanessaControl':
                    await vscode.commands.executeCommand('kotTestToolkit.vanessaControl');
                    return;
                case 'createMainScenario':
                    console.log("[PhaseSwitcherProvider] Received createMainScenario command from webview.");
                    await vscode.commands.executeCommand('kotTestToolkit.createMainScenario', {
                        groupName: typeof message.groupName === 'string' ? message.groupName : undefined
                    });
                    return;
                case 'createProcess':
                    await vscode.commands.executeCommand('kotTestToolkit.createProcess', { groupName: typeof message.groupName === 'string' ? message.groupName : undefined });
                    return;
                case 'addProcessSteps': {
                    const target = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                    if (target?.kind === 'process') { await vscode.commands.executeCommand('kotTestToolkit.addProcessSteps', target); }
                    return;
                }
                case 'editProcessSteps': {
                    const target = await this.resolveScenarioRuntimeOperationTarget(runtimeTargetFromMessage());
                    if (target?.kind === 'process') { await vscode.commands.executeCommand('kotTestToolkit.editProcessSteps', target); }
                    return;
                }
                case 'openCompilerBuildReport':
                    await this.openCompilerBuildReport();
                    return;
                case 'openYamlParametersManager':
                    console.log("[PhaseSwitcherProvider] Received openYamlParametersManager command from webview.");
                    await vscode.commands.executeCommand('kotTestToolkit.openYamlParametersManager');
                    return;
            }
        }, undefined, this._context.subscriptions);

        // Добавляем обработчик изменения видимости
        webviewView.onDidChangeVisibility(async () => {
            this._standaloneFeatureController?.setVisible(webviewView.visible);
            if (webviewView.visible) {
                console.log("[PhaseSwitcherProvider] View became visible. Refreshing state.");
                await this._sendInitialState(webviewView.webview);
            }
        }, null, this._context.subscriptions);


        webviewView.onDidDispose(() => {
            this._standaloneFeatureController?.dispose();
            this._standaloneFeatureController = null;
            console.log("[PhaseSwitcherProvider] View disposed.");
            this.disposeScenarioFileUiState();
            this._view = undefined;
        }, null, this._context.subscriptions);

        // Первоначальная загрузка данных при первом разрешении
        if (webviewView.visible) {
            await this._sendInitialState(webviewView.webview);
        }

        console.log("[PhaseSwitcherProvider] Webview resolved successfully.");
    }

    private async _sendInitialState(webview: vscode.Webview) {
        console.log("[PhaseSwitcherProvider:_sendInitialState] Preparing and sending initial state...");
        if (!this.getScenarioCatalog()) {
            webview.postMessage({ command: 'updateStatus', text: this.t('Scanning files...'), enableControls: false });
        }

        // Panels are always enabled now
        const switcherEnabled = true;
        const assemblerEnabled = true;
        const driveFeaturesEnabled = workspaceSettings
            .getConfiguration('kotTestToolkit')
            .get<boolean>('assembleScript.showDriveFeatures', false);
        const highlightAffectedMainScenariosEnabled = this.isAffectedMainScenarioHighlightEnabled();
        const filterRelatedScenariosEnabled = this.isRelatedScenarioFilterEnabled();

        const workspaceFolders = vscode.workspace.workspaceFolders;
        if (!workspaceFolders || workspaceFolders.length === 0) {
            kotUi.showErrorMessage(this.t('Please open a project folder.'));
            webview.postMessage({ command: 'loadInitialState', error: this.t('Project folder is not open') });
            webview.postMessage({ command: 'updateStatus', text: this.t('Error: Project folder is not open') });
            this.invalidateScenarioCatalog(true);
            return;
        }
        const workspaceRootUri = workspaceFolders[0].uri;

        // Use the published catalog if available, otherwise scan.
        let catalog = this.getScenarioCatalog();
        if (!catalog) {
            console.log('[PhaseSwitcherProvider:_sendInitialState] Refreshing scenario catalog.');
            try {
                catalog = await this.ensureFreshScenarioCatalog();
            } catch (scanError: any) {
                console.error("[PhaseSwitcherProvider:_sendInitialState] Error during cache refresh:", scanError);
                kotUi.showErrorMessage(this.t('Error scanning scenario files: {0}', scanError.message || scanError));
                this.invalidateScenarioCatalog(true);
                catalog = null;
            }
        } else {
            console.log(`[PhaseSwitcherProvider:_sendInitialState] Using existing catalog with ${catalog.all.length} definitions`);
        }

        await this.getProjectScenarioGroups();
        let states: { [key: string]: 'checked' | 'unchecked' | 'disabled' } = {};
        let status = this.t('Scan error or no tests found');
        let tabDataForUI: { [tabName: string]: PhaseSwitcherWebviewTestInfo[] } = {}; // Данные только для UI Test Manager
        let checkedCount = 0;
        let testsForPhaseSwitcherCount = 0;


        if (catalog) {
            status = this.t('Checking test state...');
            webview.postMessage({ command: 'updateStatus', text: status });

            const testsForPhaseSwitcherProcessing = this.getMainScenariosFromCatalog();
            testsForPhaseSwitcherCount = testsForPhaseSwitcherProcessing.length;
            const savedSelectionStates = await this.getMainScenarioSelectionStates(testsForPhaseSwitcherProcessing);

            for (const info of testsForPhaseSwitcherProcessing) {
                const scenarioKey = getScenarioRuntimeKey(info);
                const isChecked = savedSelectionStates[scenarioKey] === true;
                states[scenarioKey] = isChecked ? 'checked' : 'unchecked';
                if (isChecked) {
                    checkedCount++;
                }
            }
            
            // Группируем и сортируем данные только для тех тестов, что идут в UI
            tabDataForUI = this._groupAndSortTestData(testsForPhaseSwitcherProcessing);


            status = this.t('State loaded: \n{0} / {1} enabled', String(checkedCount), String(testsForPhaseSwitcherCount));
        } else {
            status = this.t('No tests found or scan error.');
        }

        console.log(`[PhaseSwitcherProvider:_sendInitialState] State check complete. Status: ${status}`);
        this.pruneScenarioBuildArtifactsByCache();
        const runArtifacts = this.buildRunArtifactsState();
        const attachmentPathsByScenario = this._scenarioAttachmentSearchPaths ?? {};

        // Re-evaluate active editor against the current (possibly just-updated) scan root.
        // _activeScenarioUriForHighlight may be stale if the scan root changed after the
        // last onDidChangeActiveTextEditor event (e.g. after saving yaml params with an
        // external absolute ScenarioFolder path).
        this.handleActiveEditorChanged(vscode.window.activeTextEditor);

        const relationshipState = this._relationshipService?.getState() ?? {
            enabled: highlightAffectedMainScenariosEnabled,
            currentLabel: null,
            currentScenarioKeys: [],
            relationships: [],
            affectedMainScenarioKeys: [],
            affectedPhaseNames: [],
            currentDefinitionIds: [],
            definitionRelationships: [],
            revision: 0
        };
        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        const yamlParametersManager = YamlParametersManager.getInstance(this._context);
        const yamlParametersProfiles = await yamlParametersManager.getProfilesSummary();
        const driveModes = driveFeaturesEnabled
            ? getDriveLaunchModes(await yamlParametersManager.loadGlobalVanessaVariables()) : undefined;
        webview.postMessage({
            command: 'loadInitialState',
            vanessaControlState: this._vanessaControlState,
            tabData: tabDataForUI, // Передаем отфильтрованные и сгруппированные данные для UI
            scenarioGroups: this._projectLibraryGroups,
            states: states,
            runArtifacts,
            attachmentPathsByScenario,
            relationshipState,
            yamlParametersProfiles,
            driveModes,
            settings: {
                assemblerEnabled: assemblerEnabled,
                switcherEnabled: switcherEnabled,
                driveFeaturesEnabled: driveFeaturesEnabled,
                highlightAffectedMainScenarios: highlightAffectedMainScenariosEnabled,
                filterRelatedScenarios: filterRelatedScenariosEnabled,
                statusFilter: this._statusFilterService?.getMode() ?? 'all',
                buildInProgress: this._isBuildInProgress,
                scenarioRepairInProgress: this._isScenarioRepairInProgress,
                scenarioRepairCancelling: this._isScenarioRepairCancelling,
                advancedLoggingEnabled: this.isAdvancedOutputLoggingEnabled()
            },
            error: !catalog ? status : undefined
        });
        // Enable controls only if there are tests and no build is running
        const hasTests = !!catalog && testsForPhaseSwitcherCount > 0;
        if (this._isBuildInProgress) {
            webview.postMessage({
                command: 'updateStatus',
                text: this.t('Building tests in progress...'),
                enableControls: false,
                target: 'main'
            });
            webview.postMessage({
                command: 'updateStatus',
                text: this.t('Building tests in progress...'),
                enableControls: false,
                target: 'assemble'
            });
        } else {
            webview.postMessage({
                command: 'updateStatus',
                text: hasTests ? '' : status,
                enableControls: hasTests
            });
        }

        // Publish the catalog first; runtime outputs and recursive attachment
        // indexing must not hold the test list behind the scanning status.
        void Promise.allSettled([
            this.restoreScenarioBuildArtifactsFromDiskIfNeeded(workspaceRootUri),
            this._standaloneFeatureService?.ensureReady().then(async snapshot => {
                this.syncStandaloneFeatureArtifacts(snapshot);
                await this._standaloneFeatureController?.postSnapshot();
            })
        ])
            .then(async results => {
                for (const result of results) {
                    if (result.status === 'rejected') {
                        console.warn('[PhaseSwitcherProvider:_sendInitialState] Deferred startup resources failed:', result.reason);
                    }
                }
                this.sendRunArtifactsStateToWebview();
                await this.sendScenarioAttachmentSearchPathsToWebview();
            })
            .catch(error => {
                console.warn('[PhaseSwitcherProvider:_sendInitialState] Deferred startup artifacts restore failed:', error);
            });

        void this.synchronizeFavoriteEntriesWithCache({ skipEnsureFreshCache: true })
            .then(() => this.refreshActiveScenarioFavoriteContext())
            .catch(error => {
                console.warn('[PhaseSwitcherProvider:_sendInitialState] Deferred favorites sync failed:', error);
            });
    }

    /**
     * Builds 1C:Enterprise startup parameters based on configuration settings
     */
    private async ensureSharedStartupInfobaseReady(
        oneCClientPath: string,
        progressTitle: string,
        showProgressNotification: boolean = true
    ): Promise<EnsureSharedStartupInfobaseResult | null> {
        const startupInfobase = await loadStartupInfobase();
        try {
            return await startupInfobase.ensureSharedStartupInfobaseReady(this._context, oneCClientPath, {
                showOutputPanel: false,
                showProgressNotification,
                progressTitle
            });
        } catch (error: any) {
            const message = error?.message || String(error);
            const openOutput = this.t('Open Output');
            kotUi.showErrorMessage(
                this.t('Failed to prepare shared startup infobase: {0}', message),
                openOutput
            ).then(selection => {
                if (selection === openOutput) {
                    startupInfobase.getSharedStartupInfobaseOutputChannel().show(true);
                }
            });
            return null;
        }
    }

    private stripSharedStartupAuthenticationArgs(args: string[]): string[] {
        const result: string[] = [];
        for (let index = 0; index < args.length; index += 1) {
            const token = args[index];
            const normalizedToken = token.trim().toLowerCase();
            if (normalizedToken === '/n' || normalizedToken === '/p') {
                index += 1;
                continue;
            }

            result.push(token);
        }

        return result;
    }

    /**
     * Builds 1C:Enterprise startup parameters based on configuration settings
     */
    private buildStartupParams(
        startupInfobasePath: string,
        authentication: SharedStartupInfobaseAuthentication | null
    ): string[] {
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const startupParameters = config.get<string>('startupParams.parameters') || '/L ru /DisableStartupMessages /DisableStartupDialogs';

        const params = [
            "ENTERPRISE",
            `/IBConnectionString`, buildFileInfobaseConnectionArgument(startupInfobasePath, { trailingSemicolon: true, commandLine: true })
        ];

        if (authentication?.username) {
            params.push('/N', authentication.username);
            if (authentication.password) {
                params.push('/P', authentication.password);
            }
        }

        // Add custom startup parameters (split by space and filter empty strings)
        if (startupParameters.trim()) {
            const customParams = this.stripSharedStartupAuthenticationArgs(
                startupParameters.trim().split(/\s+/).filter(p => p.length > 0)
            );
            params.push(...customParams);
            console.log(`[PhaseSwitcherProvider] ${this.t('Using startup parameters: {0}', startupParameters.trim())}`);
        } else {
            console.log(`[PhaseSwitcherProvider] ${this.t('Using default startup parameters')}`);
        }

        return params;
    }

    /**
     * Gets project structure paths from configuration
     */
    private async refreshFirstLaunchArchiveAvailabilityContext(): Promise<boolean> {
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const driveFeaturesEnabled = config.get<boolean>('assembleScript.showDriveFeatures', false);
        const firstLaunchFolderSetting = (config.get<string>('paths.firstLaunchFolder') || '').trim();
        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        let available = false;

        if (driveFeaturesEnabled && firstLaunchFolderSetting && workspaceRootUri) {
            const firstLaunchFolderUri = path.isAbsolute(firstLaunchFolderSetting)
                ? vscode.Uri.file(firstLaunchFolderSetting)
                : vscode.Uri.joinPath(workspaceRootUri, firstLaunchFolderSetting);
            try {
                await vscode.workspace.fs.stat(firstLaunchFolderUri);
                available = true;
            } catch {
                available = false;
            }
        }

        await vscode.commands.executeCommand(
            'setContext',
            'kotTestToolkit.firstLaunchArchiveAvailable',
            available
        );
        return available;
    }

    private getProjectPaths(workspaceRootUri: vscode.Uri) {
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const firstLaunchFolderSetting = (config.get<string>('paths.firstLaunchFolder') || '').trim();
        const firstLaunchFolder = firstLaunchFolderSetting.length > 0
            ? (path.isAbsolute(firstLaunchFolderSetting)
                ? vscode.Uri.file(firstLaunchFolderSetting)
                : vscode.Uri.joinPath(workspaceRootUri, firstLaunchFolderSetting))
            : null;

        return {
            buildScenarioBddEpf: vscode.Uri.file(resolveCompilerPath(config.get<string>('paths.buildScenarioBddEpf') || 'build/BuildScenarioBDD.epf', workspaceRootUri.fsPath)),
            yamlSourceDirectory: path.isAbsolute(getScenarioScanRootPath())
                ? getScenarioScanRootPath()
                : path.join(workspaceRootUri.fsPath, getScenarioScanRootPath()),
            firstLaunchFolder
        };
    }

    private normalizeBuildParameterKey(key: string): string {
        return String(key).trim().toLowerCase().replace(/[_\-\s]/g, '');
    }

    private getBuildParameterValue(parameters: Array<{ key: string; value: string }>, ...aliases: string[]): string {
        return getCompilerBuildParameterValue(parameters, ...aliases);
    }

    private resolveFeatureFolderUriFromBuildParameters(
        workspaceRootUri: vscode.Uri,
        buildParameters: Array<{ key: string; value: string }>
    ): vscode.Uri | null {
        const rawFeatureFolder = this.getBuildParameterValue(buildParameters, 'FeatureFolder');
        if (!rawFeatureFolder) {
            return null;
        }

        const resolvedPath = resolveWorkspaceOwnedPath(
            workspaceRootUri.fsPath,
            rawFeatureFolder
        );
        if (!resolvedPath) {
            return null;
        }

        return vscode.Uri.file(path.normalize(resolvedPath));
    }

    private resolveFeatureArtifactsRootUri(
        workspaceRootUri: vscode.Uri,
        buildParameters: Array<{ key: string; value: string }>
    ): vscode.Uri | null {
        const featureFolderUri = this.resolveFeatureFolderUriFromBuildParameters(workspaceRootUri, buildParameters);
        if (!featureFolderUri) {
            return null;
        }

        const total = Number(getCompilerBuildParameterValue(buildParameters, 'ThreadTotal', 'ThreadsCount') || '1');
        const modelDbId = this.getBuildParameterValue(buildParameters, 'ModelDBid');
        return modelDbId && total <= 1 ? vscode.Uri.joinPath(featureFolderUri, modelDbId) : featureFolderUri;
    }

    private isSameOrNestedPath(candidatePath: string, basePath: string): boolean {
        const normalize = (value: string) => {
            const resolved = path.resolve(value);
            return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        };

        const candidate = normalize(candidatePath);
        const base = normalize(basePath);
        if (candidate === base) {
            return true;
        }

        const relative = path.relative(base, candidate);
        return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
    }

    private resolveBuildPathUri(workspaceRootUri: vscode.Uri): vscode.Uri {
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const buildPathSetting = (config.get<string>('runtime.directory') || '').trim();

        if (buildPathSetting && path.isAbsolute(buildPathSetting)) {
            return vscode.Uri.file(buildPathSetting);
        }

        const relativeBuildPath = buildPathSetting || '.vscode/kot-runtime';
        return vscode.Uri.joinPath(workspaceRootUri, relativeBuildPath);
    }

    private resolveBuildRuntimeRootUri(
        workspaceRootUri: vscode.Uri,
        buildParameters: Array<{ key: string; value: string }>
    ): vscode.Uri {
        const configuredBuildRootUri = this.resolveBuildPathUri(workspaceRootUri);
        const featureFolderUri = this.resolveFeatureFolderUriFromBuildParameters(workspaceRootUri, buildParameters);
        if (!featureFolderUri) {
            return configuredBuildRootUri;
        }

        if (this.isSameOrNestedPath(configuredBuildRootUri.fsPath, featureFolderUri.fsPath)) {
            const safeRuntimePath = path.join(
                path.dirname(featureFolderUri.fsPath),
                `${path.basename(featureFolderUri.fsPath)}.kot-runtime`
            );
            return vscode.Uri.file(safeRuntimePath);
        }

        return configuredBuildRootUri;
    }

    private scheduleScenarioArtifactRefresh(): void {
        if (!this._scenarioArtifactBuildRootPath) {
            return;
        }
        if (this._scenarioArtifactRefreshTimer) {
            clearTimeout(this._scenarioArtifactRefreshTimer);
        }
        this._scenarioArtifactRefreshTimer = setTimeout(() => {
            this._scenarioArtifactRefreshTimer = null;
            const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
            if (!workspaceRootUri) {
                return;
            }
            void this.refreshScenarioBuildArtifactsFromDisk(workspaceRootUri).catch(error => {
                console.warn('[PhaseSwitcherProvider] Deferred artifact refresh failed:', error);
            });
        }, 180);
    }

    private isRelevantScenarioArtifactWatchUri(uri: vscode.Uri): boolean {
        if (uri.scheme !== 'file' || this.isCombinedScenarioJsonArtifactPath(uri.fsPath)) {
            return false;
        }
        const basename = path.basename(uri.fsPath).toLowerCase();
        const extension = path.extname(basename);
        if (extension === '.feature' || extension === '.json') {
            return true;
        }
        const segments = uri.fsPath.split(/[\\/]+/u).map(segment => segment.toLowerCase());
        return segments.includes('files') || segments.includes('файлы');
    }

    private rearmScenarioArtifactBuildRootWatcher(buildRootUri: vscode.Uri): void {
        const nextPath = this.normalizeFilePathForComparison(buildRootUri.fsPath);
        if (this._scenarioArtifactBuildRootWatcher && this._scenarioArtifactBuildRootPath === nextPath) {
            return;
        }
        this.disposeScenarioArtifactBuildRootWatcher();
        this._scenarioArtifactBuildRootPath = nextPath;
        const watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(buildRootUri, '**/*')
        );
        const changed = (uri: vscode.Uri): void => {
            if (this._isBuildInProgress || !this.isRelevantScenarioArtifactWatchUri(uri)) {
                return;
            }
            this.scheduleScenarioArtifactRefresh();
        };
        watcher.onDidCreate(changed);
        watcher.onDidChange(changed);
        watcher.onDidDelete(changed);
        this._scenarioArtifactBuildRootWatcher = watcher;
    }

    private disposeScenarioArtifactBuildRootWatcher(): void {
        this._scenarioArtifactBuildRootWatcher?.dispose();
        this._scenarioArtifactBuildRootWatcher = null;
        this._scenarioArtifactBuildRootPath = null;
    }

    private async refreshScenarioBuildArtifactsFromDisk(workspaceRootUri: vscode.Uri): Promise<void> {
        if (this._scenarioArtifactsRefreshPromise) {
            await this._scenarioArtifactsRefreshPromise;
            return;
        }

        const refreshPromise = this.performScenarioBuildArtifactsRefresh(workspaceRootUri);
        this._scenarioArtifactsRefreshPromise = refreshPromise;
        try {
            await refreshPromise;
        } finally {
            if (this._scenarioArtifactsRefreshPromise === refreshPromise) {
                this._scenarioArtifactsRefreshPromise = null;
            }
        }
    }

    private async performScenarioBuildArtifactsRefresh(workspaceRootUri: vscode.Uri): Promise<void> {
        const catalog = this.getScenarioCatalog();
        if (!catalog || catalog.all.length === 0) {
            this._scenarioBuildArtifacts.clear();
            this.updateStandaloneCompiledExclusions();
            this.sendRunArtifactsStateToWebview();
            return;
        }

        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        const yamlParametersManager = YamlParametersManager.getInstance(this._context);
        const buildParameters = await yamlParametersManager.loadParameters();
        const buildRootUri = this.resolveFeatureArtifactsRootUri(workspaceRootUri, buildParameters);
        if (!buildRootUri) {
            this.disposeScenarioArtifactBuildRootWatcher();
            this._scenarioBuildArtifacts.clear();
            this.updateStandaloneCompiledExclusions();
            this.sendRunArtifactsStateToWebview();
            return;
        }
        this.rearmScenarioArtifactBuildRootWatcher(buildRootUri);

        let featureFiles: vscode.Uri[] = [];
        let jsonFiles: vscode.Uri[] = [];
        try {
            const discoveredArtifacts = await collectScenarioArtifactPaths(buildRootUri.fsPath);
            featureFiles = discoveredArtifacts.featurePaths.map(vscode.Uri.file);
            jsonFiles = discoveredArtifacts.jsonPaths.map(vscode.Uri.file);
        } catch (error) {
            console.warn('[PhaseSwitcherProvider] Failed to discover compiled scenario artifacts:', error);
        }

        await this.updateScenarioBuildArtifacts(featureFiles, buildRootUri, undefined, jsonFiles);
        if (this._scenarioBuildArtifacts.size > 0) {
            await this.ensureCombinedScenarioJsonArtifacts(workspaceRootUri.fsPath);
        }
        this.sendRunArtifactsStateToWebview();
    }

    private async restoreScenarioBuildArtifactsFromDiskIfNeeded(workspaceRootUri: vscode.Uri): Promise<void> {
        if (this._startupArtifactsRestoreAttempted) {
            return;
        }
        if (this._scenarioBuildArtifacts.size > 0) {
            return;
        }
        this._startupArtifactsRestoreAttempted = true;
        await this.refreshScenarioBuildArtifactsFromDisk(workspaceRootUri);
        if (this._scenarioBuildArtifacts.size === 0) {
            return;
        }

        this._staleBuiltScenarioNames = new Set(this._scenarioBuildArtifacts.keys());
        this.clearCompiledScenarioExecutionStates();
    }

    /**
     * Builds СборкаТекстовСценариев /C command with custom parameters and ErrorFolder
     */
    private buildBuildScenarioBddArgs(jsonParamsPath: string, resultFilePath: string, logFilePath: string, errorFolderPath: string): string[] {
        // Ensure ErrorFolder path ends with a slash
        const errorFolderWithSlash = errorFolderPath.endsWith(path.sep) ? errorFolderPath : errorFolderPath + path.sep;

        const command = `СобратьСценарии;JsonParams=${jsonParamsPath};ResultFile=${resultFilePath};LogFile=${logFilePath};ErrorFolder=${errorFolderWithSlash}`;

        return ['/C', command];
    }

    /**
     * Ensures BuildErrors folder exists and is empty
     */
    private async prepareBuildErrorsFolder(buildPathUri: vscode.Uri, outputChannel: vscode.OutputChannel): Promise<vscode.Uri> {
        const buildErrorsPathUri = vscode.Uri.joinPath(buildPathUri, 'BuildErrors');
        
        try {
            // Try to stat the directory to see if it exists
            await vscode.workspace.fs.stat(buildErrorsPathUri);
            
            // Directory exists, clear its contents
            this.outputAdvanced(outputChannel, this.t('Clearing BuildErrors folder: {0}', buildErrorsPathUri.fsPath));
            const existingFiles = await vscode.workspace.fs.readDirectory(buildErrorsPathUri);
            for (const [name, type] of existingFiles) {
                const itemUri = vscode.Uri.joinPath(buildErrorsPathUri, name);
                if (type === vscode.FileType.File) {
                    await vscode.workspace.fs.delete(itemUri);
                } else if (type === vscode.FileType.Directory) {
                    await vscode.workspace.fs.delete(itemUri, { recursive: true });
                }
            }
        } catch (error: any) {
            if (error.code === 'FileNotFound' || error.code === 'ENOENT') {
                // Directory doesn't exist, create it
                this.outputAdvanced(outputChannel, this.t('Creating BuildErrors folder: {0}', buildErrorsPathUri.fsPath));
                await vscode.workspace.fs.createDirectory(buildErrorsPathUri);
            } else {
                throw error;
            }
        }
        
        return buildErrorsPathUri;
    }

    /**
     * Checks BuildErrors folder for error files and notifies user if errors are found
     * @returns true if errors were found, false if build was successful
     */
    private async checkBuildErrors(buildErrorsPathUri: vscode.Uri, outputChannel: vscode.OutputChannel): Promise<{hasErrors: boolean, junitFileUri?: vscode.Uri, errorCount?: number}> {
        try {
            const collect = async (directory: string): Promise<string[]> => {
                const entries = await fs.promises.readdir(directory, { withFileTypes: true });
                const files = await Promise.all(entries.map(entry => entry.isDirectory()
                    ? collect(path.join(directory, entry.name)) : entry.isFile() ? [path.join(directory, entry.name)] : []));
                return files.flat();
            };
            const files = await collect(buildErrorsPathUri.fsPath);
            let errorCount = 0;
            let junitFileUri: vscode.Uri | undefined;
            for (const file of files) {
                if (/junit[^/\\]*\.xml$/iu.test(file)) {
                    const report = parseCompilerJUnit(await fs.promises.readFile(file, 'utf8'));
                    if (!report) { errorCount++; continue; }
                    const failures = report.summary.failures + report.summary.errors;
                    if (failures) {
                        junitFileUri = vscode.Uri.file(file);
                        errorCount += failures;
                        await this.parseAndShowJunitErrors(junitFileUri, outputChannel, false);
                    }
                } else {
                    errorCount++;
                    this.outputError(outputChannel, this.t('Compiler error report: {0}', file));
                }
            }
            return { hasErrors: errorCount > 0, errorCount, junitFileUri };
        } catch (error: any) {
            if (error?.code === 'ENOENT') { return { hasErrors: false, errorCount: 0 }; }
            this.outputError(outputChannel, this.t('Error checking build errors: {0}', error.message || error), error);
            return { hasErrors: true, errorCount: 1 };
        }
    }

    /**
     * Parses JUnit XML file and shows detailed error information
     */
    private async parseAndShowJunitErrors(junitFileUri: vscode.Uri, outputChannel: vscode.OutputChannel, showNotification: boolean = true): Promise<number> {
        try {
            const report = parseCompilerJUnit(await fs.promises.readFile(junitFileUri.fsPath, 'utf8'));
            if (!report) { throw new Error(this.t('Compiler JUnit report is malformed.')); }
            const failed = report.entries.filter(entry => entry.status === 'failed' || entry.status === 'error');
            for (const entry of failed) {
                this.outputError(outputChannel, `${entry.name || entry.suiteName}: ${entry.message || entry.details}`);
            }
            const count = Math.max(failed.length, report.summary.failures + report.summary.errors);
            if (count && showNotification) { kotUi.showErrorMessage(this.t('Build failed with {0} compilation error(s):', String(count))); }
            return count;
        } catch (error: any) {
            this.outputError(outputChannel, this.t('Error checking build errors: {0}', error?.message || String(error)), error);
            return 1;
        }
    }

    private async openBuiltFeatureFiles(featureFiles: vscode.Uri[]): Promise<void> {
        if (!featureFiles.length) {
            return;
        }

        if (featureFiles.length === 1) {
            const doc = await vscode.workspace.openTextDocument(featureFiles[0]);
            await vscode.window.showTextDocument(doc, { preview: false });
            return;
        }

        let first = true;
        for (const featureFile of featureFiles) {
            const doc = await vscode.workspace.openTextDocument(featureFile);
            await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: !first });
            first = false;
        }
    }

    public async openCompilerBuildReport(): Promise<void> {
        let reportPath = this._lastCompilerBuildReportPath;
        if (!reportPath) {
            const root = vscode.workspace.workspaceFolders?.[0]?.uri;
            if (root) {
                const { YamlParametersManager } = await import('./yamlParametersManager.js');
                const parameters = await YamlParametersManager.getInstance(this._context).loadParameters();
                reportPath = path.join(this.resolveBuildRuntimeRootUri(root, parameters).fsPath, 'compiler-build-report.md');
            }
        }
        if (!reportPath || !fs.existsSync(reportPath)) {
            kotUi.showInformationMessage(this.t('Build report is not available. Compile tests first.'));
            return;
        }
        const source = await fs.promises.readFile(reportPath, 'utf8');
        const upgraded = upgradeCompilerReportFileLinks(source, reportPath);
        if (source !== upgraded) { await fs.promises.writeFile(reportPath, upgraded, 'utf8'); }
        await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.file(reportPath));
    }

    /** Command-time I/O only; session status polling never scans the YAML corpus. */
    public async loadVanessaYamlControlBuild(agentSelection?: readonly string[]): Promise<VanessaYamlBuild | undefined> {
        if (this._isBuildInProgress) { throw new Error('Please wait for the current build to finish.'); }
        const root = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!root) { return undefined; }
        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        const profile = await YamlParametersManager.getInstance(this._context).loadActiveProfileSnapshot();
        const outputRoot = this.resolveFeatureFolderUriFromBuildParameters(root, [...profile.buildParameters])?.fsPath;
        if (!outputRoot) { return undefined; }
        const manifest = await readCompilerBuildManifest(outputRoot);
        if (!manifest) { return undefined; }
        try {
            const selection = agentSelection ? projectScenarioBuildSelection(this.getMainScenariosFromCatalog(),
                Object.fromEntries(this.getMainScenariosFromCatalog().map(info => [getScenarioRuntimeKey(info), agentSelection.includes(getScenarioRuntimeKey(info))]))) : undefined;
            const captured = await this.captureCompilerControlInputs(root, profile, selection);
            const sourceUris = new Set(captured.inputs.files.map(file => file.uri));
            if (vscode.workspace.textDocuments.some(document => document.isDirty && sourceUris.has(document.uri.toString()))) {
                throw new Error('Save YAML sources and dependencies before controlling Vanessa.');
            }
            const artifacts = await readCompilerBuildManifestArtifacts(outputRoot, manifest);
            if (this._isBuildInProgress) { throw new Error('Please wait for the current build to finish.'); }
            return prepareCompilerControlMappingContext({ outputRoot, manifest, inputs: captured.inputs, sources: captured.sources, artifacts: artifacts.contents });
        } catch (error) {
            if (error instanceof Error && ['Save YAML sources and dependencies before controlling Vanessa.', 'Please wait for the current build to finish.'].includes(error.message)) { throw error; }
            throw new Error('Compile this test again: the YAML source or build changed.');
        }
    }

    private async captureCompilerControlInputs(
        workspaceRootUri: vscode.Uri,
        profile?: ActiveYamlParametersProfile,
        selection?: { readonly enabledKeys: readonly string[]; readonly disabledKeys: readonly string[] }
    ): Promise<CompilerBuildCapturedInputs> {
        if (!profile) {
            const { YamlParametersManager } = await import('./yamlParametersManager.js');
            profile = await YamlParametersManager.getInstance(this._context).loadActiveProfileSnapshot();
        }
        selection ??= await this.getMainScenarioSelectionSnapshotForBuild();
        const parameters = profile.buildParameters;
        const root = workspaceRootUri.fsPath;
        const model = getCompilerBuildParameterValue(parameters, 'ModelDbSettings');
        return captureCompilerBuildInputs({
            sourceRoots: [getCompilerBuildParameterValue(parameters, 'TestFolder', 'ScenarioFolder'),
                getCompilerBuildParameterValue(parameters, 'TestFolder', 'ProcessFolder')]
                .filter(value => value.trim()).map(value => resolveCompilerPath(value, root)),
            compilerPath: this.getProjectPaths(workspaceRootUri).buildScenarioBddEpf.fsPath,
            modelDbSettingsPath: model ? resolveCompilerPath(model, root) : undefined,
            uriForPath: file => vscode.Uri.file(file).toString(),
            configuration: { formatRevision: 1, profile: JSON.parse(JSON.stringify(profile)), enabledKeys: [...selection.enabledKeys].sort(), disabledKeys: [...selection.disabledKeys].sort(),
                showDriveFeatures: workspaceSettings.getConfiguration('kotTestToolkit').get<boolean>('assembleScript.showDriveFeatures', false),
                azureProject: process.env.SYSTEM_TEAM_PROJECT || '' }
        });
    }

    private async verifyCompilerBuildPreflight(
        parameters: readonly YamlParameter[], enabledRootUris: readonly string[], catalog: ScenarioCatalog,
        workspaceRootPath: string, outputChannel: vscode.OutputChannel, capturedSources?: readonly CompilerBuildSource[]
    ): Promise<CompilerBuildSource[]> {
        const roots = new Set([
            getCompilerBuildParameterValue(parameters, 'TestFolder', 'ScenarioFolder'),
            getCompilerBuildParameterValue(parameters, 'TestFolder', 'ProcessFolder')
        ].filter(value => value.trim()).map(value => resolveCompilerPath(value, workspaceRootPath)));
        const inCompilerRoots = (file: string) => [...roots].some(root => this.isSameOrNestedPath(file, root));
        for (const uri of enabledRootUris) {
            const file = vscode.Uri.parse(uri).fsPath;
            if (!inCompilerRoots(file)) { throw new Error(this.t('Selected source is outside SPPR input folders: {0}', file)); }
        }
        const paths = new Set(catalog.all.map(info => info.yamlFileUri.fsPath).filter(inCompilerRoots));
        for (const root of capturedSources ? [] : roots) {
            for (const uri of await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(root), '**/*.yaml'), '**/{.git,node_modules,.vscode,.kot}/**')) {
                paths.add(uri.fsPath);
            }
        }
        const sources: CompilerBuildSource[] = capturedSources ? [...capturedSources] : [];
        const queue = capturedSources ? [] : [...paths]; let index = 0;
        // A bounded pool avoids opening native editor models for the whole corpus.
        await Promise.all(Array.from({ length: Math.min(8, queue.length) }, async () => {
            while (index < queue.length) {
                this.throwIfBuildCancellationRequested();
                const file = queue[index++];
                sources.push({ uri: vscode.Uri.file(file).toString(), text: await fs.promises.readFile(file, 'utf8') });
            }
        }));
        const selected = selectCompilerBuildSources(sources, enabledRootUris);
        for (const source of selected) {
            if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.toString() === source.uri)) {
                throw new Error(this.t('Save selected compiler sources before building: {0}', vscode.Uri.parse(source.uri).fsPath));
            }
        }
        const compilerParameters = workspaceSettings.getConfiguration('kotTestToolkit').get<boolean>('assembleScript.showDriveFeatures', false)
            ? parameters : parameters.filter(parameter => normalizeBuildParameterKey(parameter.key) !== 'splitfeaturefiles');
        const issues = collectCompilerBuildPreflightIssues(compilerParameters, selected, enabledRootUris);
        this._compilerBuildPreflightIssues = issues;
        for (const issue of issues) {
            const scope = issue.uri ? vscode.Uri.parse(issue.uri).fsPath : this.t('SPPR build parameters');
            const message = this.t(issue.message, ...(issue.messageArgs ?? []).map(String));
            const text = `[SPPR] ${scope}: ${message}`;
            if (issue.severity === 'error') { this.outputError(outputChannel, text); }
            else { this.outputInfo(outputChannel, text); }
        }
        const errors = issues.filter(issue => issue.severity === 'error');
        if (errors.length) {
            const reportPath = path.join(this.resolveBuildRuntimeRootUri(vscode.Uri.file(workspaceRootPath), [...parameters]).fsPath, 'compiler-build-report.md');
            await writeCompilerBuildReport([], reportPath, [], issues, (message, ...args) => this.t(message, ...args));
            this._lastCompilerBuildReportPath = reportPath;
            throw new Error(this.t('SPPR preflight failed with {0} error(s). See KOT output.', String(errors.length)));
        }
        return selected;
    }

    private async _handleRunAssembleScriptTypeScript(recordGLValue: string, agentSelection?: readonly string[]): Promise<boolean> {
        let succeeded = false;
        const methodStartLog = "[PhaseSwitcherProvider:_handleRunAssembleScriptTypeScript]";
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return false;
        }
        if (this.hasAnyScenarioRunsInProgress()) {
            kotUi.showWarningMessage(this.t('Cannot start build while scenario run is in progress.'));
            return false;
        }
        console.log(`${methodStartLog} Starting with RecordGL=${recordGLValue}`);
        const outputChannel = this.getOutputChannel();
        outputChannel.clear();
        
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const showOutputPanel = config.get<boolean>('assembleScript.showOutputPanel');

        if (showOutputPanel) {
            outputChannel.show(true);
        }

        const webview = this._view?.webview;
        if (!webview && !agentSelection) {
            console.error(`${methodStartLog} Cannot run script, view is not available.`);
            kotUi.showErrorMessage(this.t('Failed to run assembly: Panel is not active.'));
            return false;
        }

        const sendStatus = (text: string, enableControls: boolean = false, target: 'main' | 'assemble' = 'assemble') => {
            if (this._view?.webview) {
                this._view.webview.postMessage({ 
                    command: 'updateStatus', 
                    text: text, 
                    enableControls: enableControls, 
                    target: target
                });
            } else {
                console.warn(`${methodStartLog} Cannot send status, view is not available. Status: ${text}`);
            }
        };
        
        this._isBuildInProgress = true;
        this._onDidChangeBuildState.fire(true);
        this._lastCompilerBuildReportPath = undefined;
        this._compilerBuildPreflightIssues = [];
        this._buildCancellationRequested = false;
        this._activeBuildProcesses.clear();
        if (this._view?.webview) {
            this._view.webview.postMessage({ command: 'buildStateChanged', inProgress: true });
        }
        sendStatus(this.t('Building tests in progress...'), false, 'assemble');

        try {
            await kotUi.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: this.t('Building .feature files'),
            cancellable: true
        }, async (progress, token) => {
            token.onCancellationRequested(() => {
                void this.requestBuildCancellation();
            });
            const ensureBuildNotCancelled = () => this.throwIfBuildCancellationRequested();
            let featureFileDirUri: vscode.Uri; // Объявляем здесь, чтобы была доступна в конце
            let legacyTemporaryRootUri: vscode.Uri | null = null;
            let temporarilyMovedLegacyFiles: LegacyTemporarilyMovedTestFile[] = [];
            let disabledTestFileMoveMode: LegacyTemporarilyMovedTestFilesResult['mode'] = null;
            let finalizeControlManifest: (() => Promise<void>) | undefined;
            try {
                progress.report({ increment: 0, message: this.t('Preparing...') });
                this.outputInfo(outputChannel, this.t('Starting build process...'));
                ensureBuildNotCancelled();

                const workspaceFolders = vscode.workspace.workspaceFolders;
                if (!workspaceFolders?.length) {
                    throw new Error(this.t('Project folder must be opened.'));
                }
                const workspaceRootUri = workspaceFolders[0].uri;
                const workspaceRootPath = workspaceRootUri.fsPath;

                const { YamlParametersManager } = await import('./yamlParametersManager.js');
                const yamlParametersManager = YamlParametersManager.getInstance(this._context);
                await this.ensureFreshScenarioCatalog();
                let buildProfile = await yamlParametersManager.loadActiveProfileSnapshot(workspaceRootUri);
                const isDrive = workspaceSettings.getConfiguration('kotTestToolkit', workspaceRootUri).get<boolean>('assembleScript.showDriveFeatures', false);
                if (isDrive) { buildProfile = await yamlParametersManager.saveDriveLaunchVariables(buildProfile.id, undefined, workspaceRootUri); }
                const baseBuildParameters = buildProfile.buildParameters.map(item => ({ ...item }));
                const parameterErrors = yamlParametersManager.validateCompilerBuildParameters(baseBuildParameters);
                if (parameterErrors.length) { throw new Error(this.t('SPPR build parameters are invalid: {0}', parameterErrors.join('; '))); }
                const mainScenarios = agentSelection ? this.getMainScenariosFromCatalog() : [];
                const selectionSnapshot = agentSelection ? projectScenarioBuildSelection(mainScenarios,
                    Object.fromEntries(mainScenarios.map(info => [getScenarioRuntimeKey(info), agentSelection.includes(getScenarioRuntimeKey(info))])))
                    : await this.getMainScenarioSelectionSnapshotForBuild();
                const catalog = await this.ensureFreshScenarioCatalog();
                const selectionValidation = validateEnabledScenarioKeys(catalog, selectionSnapshot.enabledKeys.filter(key => catalog.byUri.get(key)?.kind !== 'process'));
                if (selectionValidation.kind === 'ambiguous') {
                    const message = this.t(
                        'Build cancelled: more than one enabled scenario is named "{0}". Disable all but one definition.',
                        selectionValidation.name
                    );
                    this.outputError(outputChannel, message);
                    kotUi.showErrorMessage(message);
                    sendStatus(message, true, 'assemble');
                    return;
                }
                const scenarioKeys = new Set(catalog.all.filter(info => info.kind !== 'process').map(getScenarioRuntimeKey));
                const scenarioSelection = projectCompilerScenarioSelection(
                    catalog.all.filter(info => info.kind !== 'process' && this.isMainScenario(info)),
                    selectionSnapshot.enabledKeys
                );
                const processDefinitions = catalog.all.filter(info => info.kind === 'process');
                for (const key of selectionSnapshot.enabledKeys) {
                    const info = catalog.byUri.get(key);
                    if (info?.kind === 'process' && info.uid && !canEmbedCompilerProcess(undefined, info.uid, processDefinitions)) {
                        throw new Error(this.t('Process "{0}" contains missing, ambiguous or cyclic nested process references.', info.name));
                    }
                }
                const filterDecision = this.buildScenarioFilterDecision(scenarioSelection);
                let effectiveBuildParameters = this.applyScenarioFilterToBuildParameters(baseBuildParameters, filterDecision);
                const disabledProcesses = selectionSnapshot.disabledKeys.filter(key => catalog.byUri.get(key)?.kind === 'process');
                // Disabled process settings are isolated below. A generated ProcessFilter
                // would also enable SPPR's global definition filter and suppress main scenarios.

                effectiveBuildParameters = await adaptNestedProcessFilters(
                    effectiveBuildParameters, processDefinitions,
                    resolveCompilerPath(getCompilerBuildParameterValue(effectiveBuildParameters, 'TestFolder', 'ProcessFolder'), workspaceRootPath)
                );

                progress.report({ message: this.t('Checking compiler inputs...') });
                const controlOutputRoot = this.resolveFeatureFolderUriFromBuildParameters(workspaceRootUri, effectiveBuildParameters)?.fsPath;
                let controlInputsBefore: CompilerBuildCapturedInputs | undefined;
                try { controlInputsBefore = await this.captureCompilerControlInputs(workspaceRootUri, buildProfile, selectionSnapshot); }
                catch { this.outputInfo(outputChannel, this.t('YAML step control is unavailable for this build: compiler inputs could not be fingerprinted.')); }
                const selectedSources = await this.verifyCompilerBuildPreflight(effectiveBuildParameters, selectionSnapshot.enabledKeys, catalog, workspaceRootPath, outputChannel, controlInputsBefore?.sources);
                const dependencySources = this.checkProjectLibraries ? await Promise.all(selectedSources.map(async source => {
                    const metadata = vscode.Uri.parse(source.uri);
                    if (path.basename(metadata.fsPath) !== 'meta.yaml') { return source; }
                    const { readScenarioSource } = await import('./spprScenarioFiles.js');
                    return { ...source, text: await readScenarioSource(metadata) };
                })) : [];
                const compilerLibraries = getEffectiveCompilerLibraries(effectiveBuildParameters, workspaceRootPath);
                const compilerVanessaFolder = getEffectiveVanessaFolder(effectiveBuildParameters);
                // The compiler always adds this folder to its generated Vanessa JSON.
                if (compilerVanessaFolder) { compilerLibraries.unshift(path.join(resolveCompilerPath(compilerVanessaFolder, workspaceRootPath), 'features', 'Libraries')); }
                if (this.checkProjectLibraries && !await this.checkProjectLibraries(dependencySources,
                    compilerLibraries, async folders => {
                        this.throwIfBuildCancellationRequested();
                        await yamlParametersManager.withProjectLibraryFolder(buildProfile.id, workspaceRootPath, folders, async () => undefined);
                        const updated = await yamlParametersManager.loadActiveProfileSnapshot(workspaceRootUri);
                        if (updated.id !== buildProfile.id) { throw new Error(this.t('The active build profile changed. Retry the conversion.')); }
                        buildProfile = updated;
                        const libraries = findCompilerBuildParameter(updated.buildParameters, 'Libraries', 'VanessaLibraries');
                        if (libraries) {
                            effectiveBuildParameters = effectiveBuildParameters.filter(row => !['libraries', 'vanessalibraries'].includes(normalizeBuildParameterKey(row.key)));
                            effectiveBuildParameters.push({ ...libraries });
                        }
                        try { controlInputsBefore = await this.captureCompilerControlInputs(workspaceRootUri, buildProfile, selectionSnapshot); }
                        catch { controlInputsBefore = undefined; }
                        return true;
                    })) { return; }
                if (controlOutputRoot) { await invalidateCompilerBuildManifest(controlOutputRoot); }
                ensureBuildNotCancelled();

                const { resolveSharedStartupPlatform } = await loadSharedStartupPlatform();
                const oneCExePath = (await resolveSharedStartupPlatform(this.t.bind(this)))?.clientExePath;
                ensureBuildNotCancelled();
                if (!oneCExePath) { sendStatus(this.t('Build error.'), true, 'assemble'); return; }
                if (!fs.existsSync(oneCExePath)) {
                    sendStatus(this.t('Build error.'), true, 'assemble');
                    kotUi.showErrorMessage(this.t('1C:Enterprise client file not found at path: {0}', oneCExePath));
                    return;
                }
                const startupInfobase = await this.ensureSharedStartupInfobaseReady(oneCExePath,
                    this.t('Preparing shared startup infobase for test assembly...'), false);
                if (!startupInfobase) { sendStatus(this.t('Build error.'), true, 'assemble'); return; }

                const absoluteBuildPathUri = this.resolveBuildRuntimeRootUri(workspaceRootUri, effectiveBuildParameters);
                const absoluteBuildPath = absoluteBuildPathUri.fsPath;
                const featureArtifactsRootUri = this.resolveFeatureArtifactsRootUri(workspaceRootUri, effectiveBuildParameters);
                
                await vscode.workspace.fs.createDirectory(absoluteBuildPathUri);
                this.outputAdvanced(outputChannel, this.t('Build directory ensured: {0}', absoluteBuildPath));
                if (featureArtifactsRootUri && this.isSameOrNestedPath(absoluteBuildPathUri.fsPath, featureArtifactsRootUri.fsPath)) {
                    this.outputInfo(
                        outputChannel,
                        this.t('Build runtime path overlaps with FeatureFolder. Using isolated runtime folder: {0}', absoluteBuildPathUri.fsPath)
                    );
                }

                progress.report({ increment: 10, message: this.t('Preparing parameters...') });
                const localSettingsPath = vscode.Uri.joinPath(absoluteBuildPathUri, 'yaml_parameters.json');
                
                // Генерируем yaml_parameters.json из сохранённых параметров через Compilation and run parameters
                await yamlParametersManager.createYamlParametersFile(localSettingsPath.fsPath, effectiveBuildParameters);
                this.outputInfo(
                    outputChannel,
                    this.t(
                        'Test Manager selection: enabled {0} of {1}.',
                        String(selectionSnapshot.enabledNames.length),
                        String(selectionSnapshot.total)
                    )
                );
                if (filterDecision.key && filterDecision.codes.length > 0) {
                    this.outputInfo(
                        outputChannel,
                        this.t(
                            'Build filter applied: {0} = {1}',
                            filterDecision.key,
                            filterDecision.codes.join(';')
                        )
                    );
                } else {
                    this.outputInfo(outputChannel, this.t('Build filter applied: none.'));
                }

                ensureBuildNotCancelled();
                const legacyMoveResult = await this.temporarilyMoveDisabledScenarioTestFilesForBuild(
                    workspaceRootUri,
                    selectionSnapshot.disabledKeys.filter(key => scenarioKeys.has(key)),
                    outputChannel,
                    scenarioSelection.isolatedDisabledKeys,
                    resolveCompilerPath(getCompilerBuildParameterValue(effectiveBuildParameters, 'TestFolder', 'ScenarioFolder'), workspaceRootPath)
                );
                legacyTemporaryRootUri = legacyMoveResult.temporaryRootUri;
                temporarilyMovedLegacyFiles = legacyMoveResult.movedFiles;
                disabledTestFileMoveMode = legacyMoveResult.mode;
                if (temporarilyMovedLegacyFiles.length > 0) {
                    const message = disabledTestFileMoveMode === 'legacy'
                        ? this.t(
                            'Legacy mode: temporarily moved {0} disabled test file(s) before build.',
                            String(temporarilyMovedLegacyFiles.length)
                        )
                        : this.t(
                            'Build isolation: temporarily moved {0} disabled scenario test file(s) before build.',
                            String(temporarilyMovedLegacyFiles.length)
                        );
                    this.outputInfo(outputChannel, message);
                }

                const disabledProcessInfos = disabledProcesses.map(key => catalog.byUri.get(key)!).filter(info => info.uid);
                const processFolder = getCompilerBuildParameterValue(effectiveBuildParameters, 'TestFolder', 'ProcessFolder');
                const processSettings = await collectDisabledProcessSettingsFiles(resolveCompilerPath(processFolder, workspaceRootPath), disabledProcessInfos.map(info => ({ uid: info.uid!, name: info.name })));
                if (processSettings.length) {
                    legacyTemporaryRootUri ??= this.getLegacyDisabledTestsTempRootUri(workspaceRootUri);
                    await vscode.workspace.fs.createDirectory(legacyTemporaryRootUri);
                    for (const [index, setting] of processSettings.entries()) {
                        const sourceUri = vscode.Uri.file(setting.filePath);
                        const temporaryUri = vscode.Uri.joinPath(legacyTemporaryRootUri, `process-${index}-${path.basename(setting.filePath)}`);
                        if (vscode.workspace.textDocuments.some(document => document.isDirty && this.areUrisEqual(document.uri, sourceUri))) {
                            throw new Error(this.t('Save process run settings before compiling: {0}', setting.filePath));
                        }
                        await vscode.workspace.fs.rename(sourceUri, temporaryUri, { overwrite: false });
                        temporarilyMovedLegacyFiles.push({ scenarioName: setting.processName, sourceUri, temporaryUri });
                    }
                    this.outputInfo(outputChannel, this.t('Temporarily isolated {0} disabled process setting(s).', String(processSettings.length)));
                }

                this.outputAdvanced(outputChannel, this.t('yaml_parameters.json generated at {0}', localSettingsPath.fsPath));

                // Получаем пути проекта
                const projectPaths = this.getProjectPaths(workspaceRootUri);

                progress.report({ increment: 40, message: this.t('Building YAML in feature...') });
                this.outputInfo(outputChannel, this.t('Building YAML files to feature file...'));
                const buildScenarioBddEpfPath = projectPaths.buildScenarioBddEpf.fsPath;
                const outputRoot = this.resolveFeatureFolderUriFromBuildParameters(workspaceRootUri, effectiveBuildParameters)?.fsPath;
                if (!outputRoot) { throw new Error(this.t('FeatureFolder is required for SPPR build.')); }
                const jobs = planCompilerBuildJobs(effectiveBuildParameters, absoluteBuildPath, outputRoot);
                await fs.promises.rm(path.join(absoluteBuildPath, 'compiler-parts'), { recursive: true, force: true });
                this.clearScenarioRunArtifactsAndNotify();
                this.outputInfo(outputChannel, this.t('Compiling {0} build part(s).', String(jobs.length)));
                const customJUnit = getCompilerBuildParameterValue(effectiveBuildParameters, 'JUnitFile');
                const customJUnitFolder = getCompilerBuildParameterValue(effectiveBuildParameters, 'JUnitPath');
                const junitPath = customJUnit ? resolveCompilerPath(customJUnit, workspaceRootPath)
                    : customJUnitFolder ? path.join(resolveCompilerPath(customJUnitFolder, workspaceRootPath), 'junit_compile.xml')
                    : path.join(absoluteBuildPath, 'junit_compile.xml');
                try {
                    await runCompilerBuildJobs(jobs, async (job, signal) => {
                        ensureBuildNotCancelled();
                        await fs.promises.mkdir(job.outputPath, { recursive: true });
                        await this.prepareBuildErrorsFolder(vscode.Uri.file(job.directory), outputChannel);
                        await yamlParametersManager.createYamlParametersFile(job.parametersPath, job.parameters);
                        const args = [
                            ...this.buildStartupParams(startupInfobase.infobaseDirectory, startupInfobase.authentication),
                            '/Execute', buildScenarioBddEpfPath,
                            ...this.buildBuildScenarioBddArgs(job.parametersPath, job.resultPath, job.logPath, job.errorPath)
                        ];
                        ensureBuildNotCancelled();
                        if (signal.aborted) { throw signal.reason; }
                        await this.execute1CProcess(oneCExePath, args, workspaceRootPath, "СборкаТекстовСценариев.epf", {
                            trackAsBuildProcess: true,
                            completionMarker: { filePath: job.resultPath, waitForNonEmptyContent: true, timeoutMs: 600000 }
                        });
                        ensureBuildNotCancelled();
                        const result = (await fs.promises.readFile(job.resultPath, 'utf8')).replace(/^\uFEFF/u, '').trim();
                        if (result !== '0') { throw new Error(this.t('YAML build error. See log: {0}', job.logPath)); }
                    }, async () => {
                        await Promise.allSettled([...this._activeBuildProcesses].map(child => this.terminateChildProcessTree(child, outputChannel)));
                    });
                } finally {
                    await aggregateCompilerJUnit(jobs, junitPath).catch(error => this.outputError(outputChannel, String(error)));
                    const reportPath = path.join(absoluteBuildPath, 'compiler-build-report.md');
                    await writeCompilerBuildReport(jobs, reportPath, catalog.all.map(info => ({ uid: info.uid, code: info.processCode || info.scenarioCode, name: info.name, path: info.yamlFileUri.fsPath })), this._compilerBuildPreflightIssues, (message, ...args) => this.t(message, ...args)).then(() => {
                        this._lastCompilerBuildReportPath = reportPath;
                    }).catch(error => this.outputError(outputChannel, String(error)));
                }
                ensureBuildNotCancelled();
                await mergeCompilerBuildOutputs(jobs, outputRoot);
                await aggregateCompilerJUnit(jobs, junitPath);
                const customInventory = getCompilerBuildParameterValue(effectiveBuildParameters, 'CompileFile');
                if (customInventory) {
                    const target = resolveCompilerPath(customInventory, workspaceRootPath);
                    if (path.resolve(target) !== path.resolve(outputRoot, 'compile.txt')) {
                        await fs.promises.mkdir(path.dirname(target), { recursive: true });
                        await fs.promises.copyFile(path.join(outputRoot, 'compile.txt'), target);
                    }
                }

                progress.report({ increment: 70, message: this.t('Writing parameters...') });
                const vanessaErrorLogsDir = vscode.Uri.joinPath(absoluteBuildPathUri, "vanessa_error_logs");
                await vscode.workspace.fs.createDirectory(vanessaErrorLogsDir);

                this.outputInfo(outputChannel, this.t('Writing parameters from pipeline into tests...'));
                featureFileDirUri = featureArtifactsRootUri ?? absoluteBuildPathUri;
                this.rearmScenarioArtifactBuildRootWatcher(featureFileDirUri);
                const discoveredArtifacts = await collectScenarioArtifactPaths(featureFileDirUri.fsPath);
                const featureFiles = discoveredArtifacts.featurePaths.map(vscode.Uri.file);
                
                this.outputAdvanced(outputChannel, this.t('Feature files directory: {0}', featureFileDirUri.fsPath));
                this.outputInfo(outputChannel, this.t('Found {0} feature file(s):', featureFiles.length.toString()));
                if (this.isAdvancedOutputLoggingEnabled()) {
                    const featureNames = featureFiles.map(fileUri => path.basename(fileUri.fsPath));
                    const maxVisibleNames = 10;
                    featureNames.slice(0, maxVisibleNames).forEach((fileName, index) => {
                        outputChannel.appendLine(`${index + 1}. ${fileName}`);
                    });
                    if (featureNames.length > maxVisibleNames) {
                        outputChannel.appendLine(this.t('... and {0} more', String(featureNames.length - maxVisibleNames)));
                    }
                }

                ensureBuildNotCancelled();
                await this.updateScenarioBuildArtifacts(
                    featureFiles,
                    featureFileDirUri,
                    selectionSnapshot.enabledKeyByName,
                    discoveredArtifacts.jsonPaths.map(vscode.Uri.file)
                );
                await this.ensureUniqueVanessaRuntimePathsForArtifacts(outputChannel, workspaceRootPath);
                const driveModes = isDrive ? getDriveLaunchModes(buildProfile.globalVanessaVariables) : undefined;
                await this.ensureCombinedScenarioJsonArtifacts(workspaceRootPath, outputChannel);
                this.sendRunArtifactsStateToWebview();



                if (featureFiles.length > 0) {
                    const azureProjectName = process.env.SYSTEM_TEAM_PROJECT || ''; 

                    for (const fileUri of featureFiles) {
                        ensureBuildNotCancelled();
                        let fileContent = Buffer.from(await vscode.workspace.fs.readFile(fileUri)).toString('utf-8');
                        fileContent = fileContent.replace(/RecordGLAccountsParameterFromPipeline/g, () => driveModes?.accounting ?? recordGLValue);
                        fileContent = fileContent.replace(/AzureProjectNameParameterFromPipeline/g, azureProjectName);
                        fileContent = fileContent.replace(/DriveTradeParameterFromPipeline/g, () => driveModes?.trade ?? 'No');
                        await vscode.workspace.fs.writeFile(fileUri, Buffer.from(fileContent, 'utf-8'));
                    }
                }
                
                progress.report({ increment: 90, message: this.t('Correcting files...') });
                ensureBuildNotCancelled();
                // outputChannel.appendLine(this.t('Starting Administrator replacement processing...'));
                const companyTestFeaturePath = vscode.Uri.joinPath(featureFileDirUri, '001_Company_tests.feature');
                // outputChannel.appendLine(this.t('Target file path: {0}', companyTestFeaturePath.fsPath));
                
                try {
                    await vscode.workspace.fs.stat(companyTestFeaturePath);
                    this.outputAdvanced(outputChannel, this.t('  ✓ File found, removing "Administrator"...'));
                    
                    const companyTestContentBytes = await vscode.workspace.fs.readFile(companyTestFeaturePath);
                    let companyTestContent = Buffer.from(companyTestContentBytes).toString('utf-8');

                    const originalContent = companyTestContent;
                    companyTestContent = companyTestContent.replace(/using "Administrator"/g, 'using ""');
                    
                    if (originalContent !== companyTestContent) {
                        await vscode.workspace.fs.writeFile(companyTestFeaturePath, Buffer.from(companyTestContent, 'utf-8'));
                        // outputChannel.appendLine(this.t('  ✓ Administrator replacement completed successfully'));
                    } else {
                        // outputChannel.appendLine(this.t('  - No "Administrator" found in file, no changes needed'));
                    }

                } catch (error: any) {
                    if (error.code === 'FileNotFound') {
                        // outputChannel.appendLine(this.t('  ✗ File not found: {0}', companyTestFeaturePath.fsPath));
                    } else {
                        // outputChannel.appendLine(this.t('--- WARNING: Error applying correction to {0}: {1} ---', companyTestFeaturePath.fsPath, error.message || error));
                    }
                }

                progress.report({ increment: 95, message: this.t('Checking for build errors...') });
                ensureBuildNotCancelled();
 
                // Log built scenarios
                if (featureFiles.length > 0) {
                    this.outputInfo(outputChannel, this.t('Successfully built {0} scenario(s):', featureFiles.length.toString()));
                    featureFiles.forEach((fileUri, index) => {
                        const fileName = path.basename(fileUri.fsPath, '.feature');
                        if (index < 10) {
                            outputChannel.appendLine(`${index + 1}. ${fileName}`);
                        }
                    });
                    if (featureFiles.length > 10) {
                        outputChannel.appendLine(this.t('... and {0} more', String(featureFiles.length - 10)));
                    }
                } else {
                    this.outputInfo(outputChannel, this.t('No scenarios were built.'));
                }
                
                // Check for build errors after showing successes
                const partErrors = await Promise.all(jobs.map(job => this.checkBuildErrors(vscode.Uri.file(job.errorPath), outputChannel)));
                const junitReport = fs.existsSync(junitPath) ? parseCompilerJUnit(await fs.promises.readFile(junitPath, 'utf8')) : null;
                const hasErrors = partErrors.some(result => result.hasErrors) || Boolean(junitReport?.summary.failures || junitReport?.summary.errors);
                if (!hasErrors && junitReport && controlInputsBefore) {
                    const before = controlInputsBefore.inputs;
                    finalizeControlManifest = async () => {
                        const after = await this.captureCompilerControlInputs(workspaceRootUri, undefined, agentSelection ? selectionSnapshot : undefined);
                        const manifest = await publishCompilerBuildManifest(outputRoot, { before, after: after.inputs, successful: !this._buildCancellationRequested,
                            workers: jobs.map(job => ({ worker: job.index, prefix: jobs.length > 1 ? `part-${job.index}` : '' })) });
                        this.outputInfo(outputChannel, this.t(manifest ? 'YAML step control manifest saved.'
                            : 'YAML step control is unavailable: build inputs changed or source maps are incomplete.'));
                    };
                }
                if (hasErrors && this._lastCompilerBuildReportPath) { await this.openCompilerBuildReport().catch(error => this.outputError(outputChannel, String(error))); }
                const junitFileUri = fs.existsSync(junitPath) ? vscode.Uri.file(junitPath) : undefined;
                const errorCount = Math.max(partErrors.reduce((sum, result) => sum + (result.errorCount || 0), 0), (junitReport?.summary.failures || 0) + (junitReport?.summary.errors || 0));
                
                progress.report({ increment: 100, message: this.t('Completed!') });
                ensureBuildNotCancelled();
                
                const scenariosBuilt = featureFiles.length > 0;
                const openFeatureButtonLabel = featureFiles.length === 1
                    ? this.t('Open feature file')
                    : this.t('Open feature files');
                
                if (hasErrors && scenariosBuilt) {
                    // Has errors but some scenarios were built
                    this.outputInfo(outputChannel, this.t('Build process completed with errors, but {0} scenario(s) were built.', featureFiles.length.toString()));
                    if (junitFileUri) {
                        this.outputAdvanced(outputChannel, this.t('For more details, check {0}', junitFileUri.fsPath));
                    }
                    sendStatus(this.t('Build completed with errors.'), true, 'assemble');
                    
                    // Prepare buttons based on whether JUnit file is available
                    const buttons = [openFeatureButtonLabel, this.t('Open folder'), this.t('Show Output')];
                    if (junitFileUri) {
                        buttons.push(this.t('Open Error File'));
                    }
                    
                    kotUi.showWarningMessage(
                        this.t('Build completed: {0} successful, {1} errors.', featureFiles.length.toString(), errorCount.toString()),
                        ...buttons
                    ).then(selection => {
                        if (selection === openFeatureButtonLabel) {
                            this.openBuiltFeatureFiles(featureFiles).catch(error => {
                                console.error('[PhaseSwitcherProvider] Failed to open feature files:', error);
                            });
                        } else if (selection === this.t('Open folder')) {
                            vscode.commands.executeCommand('kotTestToolkit.openBuildFolder', featureFileDirUri.fsPath);
                        } else if (selection === this.t('Show Output')) {
                            outputChannel.show();
                        } else if (selection === this.t('Open Error File') && junitFileUri) {
                            vscode.commands.executeCommand('vscode.open', junitFileUri);
                        }
                    });
                } else if (hasErrors && !scenariosBuilt) {
                    // Has errors and no scenarios built
                    this.outputInfo(outputChannel, this.t('Build process failed - no scenarios were built.'));
                    if (junitFileUri) {
                        this.outputAdvanced(outputChannel, this.t('For more details, check {0}', junitFileUri.fsPath));
                    }
                    sendStatus(this.t('Build failed - no scenarios built.'), true, 'assemble');
                    
                    // Show single simplified notification for complete failure
                    const buttons = [this.t('Show Output')];
                    if (junitFileUri) {
                        buttons.push(this.t('Open Error File'));
                    }
                    
                    kotUi.showErrorMessage(
                        this.t('Build failed: {0} errors.', errorCount.toString()),
                        ...buttons
                    ).then(selection => {
                        if (selection === this.t('Show Output')) {
                            outputChannel.show();
                        } else if (selection === this.t('Open Error File') && junitFileUri) {
                            vscode.commands.executeCommand('vscode.open', junitFileUri);
                        }
                    });
                } else if (!hasErrors && scenariosBuilt) {
                    succeeded = true;
                    // No errors and scenarios built - perfect success
                    this.sendRunArtifactsStateToWebview();
                    this.outputInfo(outputChannel, this.t('Build process completed successfully with {0} scenario(s).', featureFiles.length.toString()));
                    sendStatus(this.t('Tests successfully built.'), true, 'assemble'); 
                kotUi.showInformationMessage(
                        this.t('Build completed: {0} successful.', featureFiles.length.toString()),
                        openFeatureButtonLabel,
                        this.t('Open folder')
                ).then(selection => {
                        if (selection === openFeatureButtonLabel) {
                            this.openBuiltFeatureFiles(featureFiles).catch(error => {
                                console.error('[PhaseSwitcherProvider] Failed to open feature files:', error);
                            });
                        } else if (selection === this.t('Open folder')) {
                        vscode.commands.executeCommand('kotTestToolkit.openBuildFolder', featureFileDirUri.fsPath);
                    }
                });
                } else {
                    // No errors but no scenarios built either (strange case)
                    this.outputInfo(outputChannel, this.t('Build process completed but no scenarios were found.'));
                    sendStatus(this.t('Build completed - no scenarios found.'), true, 'assemble');
                    kotUi.showWarningMessage(this.t('Build completed but no scenarios were found.'));
                }

            } catch (error: any) {
                finalizeControlManifest = undefined;
                if (this.isBuildCancelledError(error)) {
                    this.outputInfo(outputChannel, this.t('Build cancelled.'));
                    sendStatus(this.t('Build cancelled.'), true, 'assemble');
                    kotUi.showInformationMessage(this.t('Build cancelled by user.'));
                    return;
                }

                console.error(`${methodStartLog} Error:`, error);
                const errorMessage = error.message || String(error);
                this.outputError(outputChannel, this.t('Build error: {0}', errorMessage), error);
                if (this._lastCompilerBuildReportPath) { await this.openCompilerBuildReport().catch(reportError => this.outputError(outputChannel, String(reportError))); }

                const logFileMatch = errorMessage.match(/См\. лог:\s*(.*)/);
                if (logFileMatch && logFileMatch[1]) {
                    const logFilePath = logFileMatch[1].trim();
                    kotUi.showErrorMessage(this.t('Build error.'), this.t('Open log'))
                        .then(selection => {
                            if (selection === this.t('Open log')) {
                                vscode.workspace.openTextDocument(vscode.Uri.file(logFilePath)).then(doc => {
                                    vscode.window.showTextDocument(doc);
                                });
                            }
                        });
                } else {
                    kotUi.showErrorMessage(this.t('Build error: {0}. See Output.', errorMessage));
                }
                
                sendStatus(this.t('Build error.'), true, 'assemble'); 
            } finally {
                if (legacyTemporaryRootUri || temporarilyMovedLegacyFiles.length > 0) {
                    const movedCount = temporarilyMovedLegacyFiles.length;
                    const restoreFailures = await this.restoreTemporarilyMovedDisabledScenarioFiles(
                        legacyTemporaryRootUri,
                        temporarilyMovedLegacyFiles,
                        outputChannel
                    );
                    if (restoreFailures > 0) { finalizeControlManifest = undefined; succeeded = false; }
                    if (movedCount > 0 && restoreFailures === 0) {
                        const message = disabledTestFileMoveMode === 'legacy'
                            ? this.t(
                                'Legacy mode: restored {0} temporarily moved disabled test file(s) after build.',
                                String(movedCount)
                            )
                            : this.t(
                                'Build isolation: restored {0} temporarily moved disabled same-name scenario test file(s) after build.',
                                String(movedCount)
                            );
                        this.outputInfo(outputChannel, message);
                    }
                    legacyTemporaryRootUri = null;
                    temporarilyMovedLegacyFiles = [];
                    disabledTestFileMoveMode = null;
                }
                if (finalizeControlManifest && !this._buildCancellationRequested) {
                    try { await finalizeControlManifest(); }
                    catch { this.outputInfo(outputChannel, this.t('YAML step control is unavailable: build inputs changed or source maps are incomplete.')); }
                }
            }
        });
        } finally {
            this._isBuildInProgress = false;
            this._onDidChangeBuildState.fire(false);
            this._buildCancellationRequested = false;
            this._activeBuildProcesses.clear();
            if (this._view?.webview) {
                this._view.webview.postMessage({ command: 'buildStateChanged', inProgress: false });
            }
        }
        return succeeded;
    }

    private async execute1CProcess( 
        exePath: string, 
        args: string[], 
        cwd: string, 
        processName: string,
        options?: Execute1CProcessOptions
    ): Promise<void> {
        const outputChannel = options?.outputChannel || this.getBuildOutputChannel();
        const completionMarker = options?.completionMarker;
        const trackAsBuildProcess = options?.trackAsBuildProcess === true;

        if (trackAsBuildProcess) {
            this.throwIfBuildCancellationRequested();
        }
        
        if (process.platform === 'darwin' && completionMarker && completionMarker.filePath) {
            try {
                await vscode.workspace.fs.delete(vscode.Uri.file(completionMarker.filePath), { useTrash: false });
                this.outputAdvanced(outputChannel, `Deleted previous marker file (if existed): ${completionMarker.filePath}`);
            } catch (e: any) {
                if (e.code === 'FileNotFound') {
                    this.outputAdvanced(outputChannel, `No previous marker file to delete: ${completionMarker.filePath}`);
                } else {
                    this.outputAdvanced(outputChannel, `Warning: Could not delete marker file ${completionMarker.filePath}: ${e.message}`);
                }
            }
        }

        return new Promise((resolve, reject) => {
            let settled = false;
            let pollInterval: NodeJS.Timeout | undefined;

            const finishResolve = () => {
                if (settled) {
                    return;
                }
                settled = true;
                if (pollInterval) {
                    clearInterval(pollInterval);
                }
                resolve();
            };
            const finishReject = (error: Error) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (pollInterval) {
                    clearInterval(pollInterval);
                }
                reject(error);
            };

            this.outputInfo(outputChannel, this.t('Launching process: {0}', processName));
            this.outputAdvanced(
                outputChannel,
                `Executing 1C process: ${processName}: ${formatProcessCommandForDisplay(exePath, args)}`
            );
            const command = buildDirectSpawnCommand(exePath, args);
            
            const child = cp.spawn(command.executable, command.args, {
                cwd: cwd,
                shell: command.shell,
                windowsHide: true
            });
            if (trackAsBuildProcess) {
                this._activeBuildProcesses.add(child);
            }

            let stdoutData = '';
            let stderrData = '';

            child.stdout?.on('data', (data) => { 
                stdoutData += data.toString();
            });
            child.stderr?.on('data', (data) => { 
                stderrData += data.toString();
            });

            child.on('error', (error) => {
                if (trackAsBuildProcess) {
                    this._activeBuildProcesses.delete(child);
                }
                if (trackAsBuildProcess && this._buildCancellationRequested) {
                    finishReject(new BuildCancelledError(this.t('Build was cancelled by user.')));
                    return;
                }
                this.outputError(outputChannel, this.t('Error starting process {0}: {1}', processName, error.message), error);
                finishReject(new Error(this.t('Error starting process {0}: {1}', processName, error.message)));
            });

            const handleClose = (code: number | null) => {
                if (trackAsBuildProcess) {
                    this._activeBuildProcesses.delete(child);
                }
                if (trackAsBuildProcess && this._buildCancellationRequested) {
                    finishReject(new BuildCancelledError(this.t('Build was cancelled by user.')));
                    return;
                }
                this.outputAdvanced(outputChannel, `1C Process ${processName} (launcher) finished with exit code ${code}`);
                const isAcceptedCode = code === 0 || (process.platform === 'darwin' && code === 255);
                if (!isAcceptedCode) {
                    this.appendProcessOutputTail(outputChannel, processName, stdoutData, stderrData);
                    const stderrText = stderrData.trim();
                    const stdoutText = stdoutData.trim();
                    const details = stderrText || stdoutText || this.t('<empty output>');
                    finishReject(new Error(this.t('Process {0} (launcher) finished with code {1}. stderr: {2}', processName, String(code), details)));
                } else {
                    finishResolve();
                }
            };

            if (process.platform === 'darwin' && completionMarker) {
                this.outputAdvanced(outputChannel, `Completion-marker polling enabled: ${completionMarker.filePath}`);
                const startTime = Date.now();
                const timeoutMs = completionMarker.timeoutMs || 180000; 
                const checkIntervalMs = completionMarker.checkIntervalMs || 2000; 

                const checkCompletion = async () => {
                    if (trackAsBuildProcess && this._buildCancellationRequested) {
                        if (trackAsBuildProcess) {
                            this._activeBuildProcesses.delete(child);
                        }
                        finishReject(new BuildCancelledError(this.t('Build was cancelled by user.')));
                        return;
                    }

                    if (Date.now() - startTime > timeoutMs) {
                        this.outputError(outputChannel, this.t('Timeout waiting for process {0} completion by marker {1}', processName, completionMarker.filePath));
                        finishReject(new Error(this.t('Timeout waiting for process {0} completion by marker {1}', processName, completionMarker.filePath)));
                        return;
                    }

                    try {
                        await vscode.workspace.fs.stat(vscode.Uri.file(completionMarker.filePath!));
                        
                        if (completionMarker.successContent || completionMarker.waitForNonEmptyContent) {
                            const content = Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.file(completionMarker.filePath!))).toString('utf-8');
                            if (completionMarker.waitForNonEmptyContent ? content.replace(/^\uFEFF/u, '').trim().length > 0
                                : content.includes(completionMarker.successContent!)) {
                                if (trackAsBuildProcess) {
                                    this._activeBuildProcesses.delete(child);
                                }
                                finishResolve();
                            }
                        } else {
                            if (trackAsBuildProcess) {
                                this._activeBuildProcesses.delete(child);
                            }
                            finishResolve();
                        }
                    } catch (e: any) {
                        if (e.code !== 'FileNotFound') {
                            this.outputAdvanced(outputChannel, `Error checking marker file ${completionMarker.filePath}: ${e.message}. Continuing polling.`);
                        }
                    }
                };
                child.on('close', (code) => {
                    if (trackAsBuildProcess) {
                        this._activeBuildProcesses.delete(child);
                    }
                    this.outputAdvanced(outputChannel, `1C Launcher ${processName} exited with code ${code}. Polling for completion continues...`);
                });
                pollInterval = setInterval(checkCompletion, checkIntervalMs);
                checkCompletion(); 

            } else {
                child.on('close', handleClose);
            }
        });
    }

    private async execute1CProcessDetached(
        exePath: string,
        args: string[],
        cwd: string,
        processName: string,
        outputChannel?: vscode.OutputChannel,
        onExit?: () => void
    ): Promise<void> {
        const targetOutputChannel = outputChannel || this.getBuildOutputChannel();
        this.outputInfo(targetOutputChannel, this.t('Launching process: {0}', processName));
        this.outputAdvanced(
            targetOutputChannel,
            `Executing detached 1C process: ${processName}: ${formatProcessCommandForDisplay(exePath, args)}`
        );

        return new Promise((resolve, reject) => {
            try {
                const command = buildDirectSpawnCommand(exePath, args);
                const child = cp.spawn(command.executable, command.args, {
                    cwd,
                    shell: command.shell,
                    windowsHide: false,
                    detached: true,
                    stdio: 'ignore'
                });

                child.on('error', (error) => {
                    onExit?.();
                    this.outputError(targetOutputChannel, this.t('Error starting process {0}: {1}', processName, error.message), error);
                    reject(new Error(this.t('Error starting process {0}: {1}', processName, error.message)));
                });

                child.once('exit', () => onExit?.());
                child.once('spawn', () => {
                    child.unref();
                    this.outputAdvanced(targetOutputChannel, `Detached process ${processName} started successfully.`);
                    resolve();
                });

            } catch (error: any) {
                reject(new Error(this.t('Error starting process {0}: {1}', processName, error?.message || String(error))));
            }
        });
    }

    /**
     * Группирует и сортирует данные тестов для отображения в Test Manager.
     * Использует только тесты, у которых есть tabName.
     */
    private _groupAndSortTestData(testCacheForUI: readonly TestInfo[]): { [tabName: string]: PhaseSwitcherWebviewTestInfo[] } {
        const grouped: { [tabName: string]: PhaseSwitcherWebviewTestInfo[] } = {};
        const displayGroups = [...(this._projectLibraryGroups ?? [])];
        const env = projectLibraryEnvironment();
        for (const group of displayGroups) { grouped[group.key ?? group.name] = []; }
        if (!testCacheForUI) {
            return grouped;
        }

        for (const info of testCacheForUI) {
            // Убедимся, что tabName существует и является строкой для группировки
            if (info.tabName && typeof info.tabName === 'string' && info.tabName.trim() !== "") {
                const root = resolveProjectLibraryRoot(info.yamlFileUri.fsPath, env.workspaceRoots, env.scanRoots);
                const section = info.kind === 'process' ? 'process' : 'main';
                const ungroupedKey = projectGroupDisplayKey(root, '');
                let ungrouped = displayGroups.find(candidate => candidate.key === ungroupedKey);
                if (!ungrouped) {
                    ungrouped = { id: '', name: 'Ungrouped', sections: [section], order: Infinity, projectRoot: root, key: ungroupedKey };
                    displayGroups.push(ungrouped);
                } else if (!ungrouped.sections.includes(section)) {
                    ungrouped = { ...ungrouped, sections: [...ungrouped.sections, section] };
                    displayGroups[displayGroups.findIndex(candidate => candidate.key === ungroupedKey)] = ungrouped;
                }
                grouped[ungroupedKey] ??= [];
                let group = displayGroups.find(candidate => candidate.projectRoot === root && candidate.name === info.tabName
                    && candidate.sections.includes(section));
                if (!group) {
                    const key = projectGroupDisplayKey(root, '');
                    group = displayGroups.find(candidate => candidate.key === key);
                    if (!group) {
                        group = { id: '', name: info.tabName, sections: [section], order: Infinity, projectRoot: root, key };
                        displayGroups.push(group);
                    } else if (!group.sections.includes(section)) {
                        group = { ...group, sections: [...group.sections, section] };
                        displayGroups[displayGroups.findIndex(candidate => candidate.key === key)] = group;
                    }
                }
                const infoForWebview: PhaseSwitcherWebviewTestInfo = {
                    scenarioKey: getScenarioRuntimeKey(info),
                    name: info.name,
                    relativePath: info.relativePath,
                    order: info.order,
                    scenarioCode: info.scenarioCode,
                    yamlFileUriString: info.yamlFileUri.toString(),
                    kind: info.kind,
                    projectRoot: root,
                    groupId: group.id,
                    entityKey: projectEntityKey(resolveProjectEntityIdentity(info.yamlFileUri.fsPath, root,
                        info.kind === 'process' ? 'process' : 'scenario', info.uid))
                };

                if (!grouped[group.key]) { grouped[group.key] = []; }
                grouped[group.key].push(infoForWebview);
            }
        }

        for (const tabName in grouped) {
            grouped[tabName].sort((a, b) => {
                const orderA = a.order !== undefined ? a.order : Infinity;
                const orderB = b.order !== undefined ? b.order : Infinity;
                if (orderA !== orderB) {
                    return orderA - orderB;
                }
                return a.name.localeCompare(b.name);
            });
        }
        this._projectLibraryGroups = displayGroups;
        return grouped;
    }

    private getScenarioNamesByUri(uri: vscode.Uri): string[] {
        const scenarioInfo = this.getScenarioCatalog()?.byUri.get(uri.toString());
        return scenarioInfo ? [scenarioInfo.name] : [];
    }

    private getScenarioNamesRelatedToUri(uri: vscode.Uri): string[] {
        const names = new Set<string>(this.getScenarioNamesByUri(uri));
        const catalog = this.getScenarioCatalog();
        if (!catalog || catalog.all.length === 0 || uri.scheme !== 'file') {
            return Array.from(names);
        }

        const workspaceRootUri = vscode.workspace.workspaceFolders?.[0]?.uri;
        if (!workspaceRootUri) {
            return Array.from(names);
        }

        const scanRootPath = resolveScanDirFsPath(workspaceRootUri);
        if (
            !this._scenarioDirectoryIndexCache
            || this._scenarioDirectoryIndexCache.catalog !== catalog
            || this._scenarioDirectoryIndexCache.scanRootPath !== scanRootPath
        ) {
            this._scenarioDirectoryIndexCache = {
                catalog,
                scanRootPath,
                index: new ScenarioDirectoryIndex(
                    catalog.all
                        .filter(info => info.yamlFileUri.scheme === 'file')
                        .map(info => ({ name: info.name, filePath: info.yamlFileUri.fsPath })),
                    scanRootPath,
                    this.normalizeFsPathForComparison(scanRootPath)
                )
            };
        }

        const normalizedUriPath = this.normalizeFsPathForComparison(uri.fsPath);
        for (const name of this._scenarioDirectoryIndexCache.index.getRelatedScenarioNames(normalizedUriPath)) {
            names.add(name);
        }

        return Array.from(names);
    }

    private getScenarioNamesByArtifactSourceUri(uri: vscode.Uri): string[] {
        if (uri.scheme !== 'file' || this._scenarioBuildArtifacts.size === 0) {
            return [];
        }

        const normalizedUriPath = path.resolve(uri.fsPath);
        const names = new Set<string>();
        for (const artifact of this._scenarioBuildArtifacts.values()) {
            if (artifact.sourceUri.scheme !== 'file') {
                continue;
            }

            const sourcePath = path.resolve(artifact.sourceUri.fsPath);
            const scenarioDir = path.dirname(sourcePath);
            if (normalizedUriPath === sourcePath || this.isPathInside(scenarioDir, normalizedUriPath)) {
                names.add(artifact.scenarioName);
            }
        }

        return Array.from(names);
    }

    private pruneScenarioBuildArtifactsByCache(): void {
        if (!this._scenarioBuildArtifacts.size) {
            return;
        }

        const catalog = this.getScenarioCatalog();
        for (const [scenarioKey, artifact] of this._scenarioBuildArtifacts) {
            const scenarioInfo = catalog?.byUri.get(scenarioKey);
            if (!scenarioInfo) {
                this._scenarioBuildArtifacts.delete(scenarioKey);
                this._staleBuiltScenarioNames.delete(scenarioKey);
                this._scenarioExecutionStates.delete(scenarioKey);
                this._scenarioLastLaunchContexts.delete(scenarioKey);
                this.clearFailedFeatureStepHighlight(scenarioKey);
                this.stopFeatureStepTracker(scenarioKey);
                this.clearTrackedRunLogWatchersForScenario(scenarioKey);
                continue;
            }

            artifact.sourceUri = scenarioInfo.yamlFileUri;
            artifact.scenarioName = scenarioInfo.name;
        }
    }

    private buildCallersByCalleeFromCache(): Map<string, Set<string>> {
        const result = new Map<string, Set<string>>();
        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return result;
        }

        const callersByCallee = ScenarioRelationshipIndex
            .fromCatalog(catalog)
            .getCallerNamesByCalleeName();
        for (const [calleeName, callerNames] of callersByCallee) {
            result.set(calleeName, new Set(callerNames));
        }
        return result;
    }

    private collectScenarioNamesWithCallers(changedScenarioNames: Iterable<string>): Set<string> {
        const callersByCallee = this.buildCallersByCalleeFromCache();
        const queue: string[] = [];
        const visited = new Set<string>();

        for (const scenarioName of changedScenarioNames) {
            const normalized = scenarioName.trim();
            if (!normalized) {
                continue;
            }
            queue.push(normalized);
        }

        while (queue.length > 0) {
            const scenarioName = queue.shift()!;
            if (visited.has(scenarioName)) {
                continue;
            }
            visited.add(scenarioName);

            const callers = callersByCallee.get(scenarioName);
            if (!callers) {
                continue;
            }
            for (const callerName of callers) {
                if (!visited.has(callerName)) {
                    queue.push(callerName);
                }
            }
        }
        return visited;
    }

    private markBuiltArtifactsAsStale(changedScenarioNames: Iterable<string>): void {
        if (!this._scenarioBuildArtifacts.size) { return; }
        const affected = this.collectScenarioNamesWithCallers(changedScenarioNames);
        for (const artifact of this._scenarioBuildArtifacts.values()) {
            if (!affected.has(artifact.scenarioName)) { continue; }
            for (const key of this.getSharedArtifactKeys(artifact.scenarioKey)) { this._staleBuiltScenarioNames.add(key); }
            const executionState = this._scenarioExecutionStates.get(artifact.scenarioKey);
            if (executionState && executionState.status !== 'running' && executionState.status !== 'failed') {
                this._scenarioExecutionStates.delete(artifact.scenarioKey);
            }
        }
    }

    private getSharedArtifactKeys(key: ScenarioRuntimeKey): ScenarioRuntimeKey[] {
        const artifact = this._scenarioBuildArtifacts.get(key);
        if (!artifact?.featurePath) { return [key]; }
        return [...this._scenarioBuildArtifacts.values()]
            .filter(candidate => candidate.featurePath === artifact.featurePath)
            .map(candidate => candidate.scenarioKey);
    }

    private setScenarioExecutionState(
        scenarioName: string,
        status: 'idle' | 'running' | 'passed' | 'failed',
        message?: string,
        runLogPath?: string,
        scenarioKey?: ScenarioRuntimeKey
    ): void {
        const key = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!key) { return; }
        for (const memberKey of this.getSharedArtifactKeys(key)) {
            const memberName = this._scenarioBuildArtifacts.get(memberKey)?.scenarioName || scenarioName;
            this.setSingleScenarioExecutionState(memberName, status, message, runLogPath, memberKey);
        }
    }

    private setSingleScenarioExecutionState(
        scenarioName: string,
        status: 'idle' | 'running' | 'passed' | 'failed',
        message?: string,
        runLogPath?: string,
        scenarioKey?: ScenarioRuntimeKey
    ): void {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!runtimeKey) {
            return;
        }
        const normalizedRunLogPath = runLogPath && runLogPath.trim().length > 0
            ? runLogPath.trim()
            : undefined;

        if (status === 'idle') {
            const tracked = this.isTrackedRunSelectedForScenario(runtimeKey);
            if (!tracked) {
                this.stopFeatureStepTracker(runtimeKey, { preserveHighlight: true });
            } else {
                this.stopFeatureStepTracker(runtimeKey);
            }
            if (this._scenarioExecutionStates.delete(runtimeKey)) {
                this.stopLiveRunLogWatcher(runtimeKey, {
                    appendMessage: this.t('Live run log watcher stopped for "{0}".', scenarioName)
                });
            }
            // The managed run has already removed its active line. Returning the
            // manager to idle must not erase the completed lines from that run.
            if (tracked || !this._runningFeatureStepHighlights.get(runtimeKey)?.completedFeatureLineNumbers.size) {
                this.refreshScenarioHighlightsBySelectedRunSource(runtimeKey);
            }
            this.sendRunArtifactsStateToWebview();
            return;
        }

        this._scenarioExecutionStates.set(runtimeKey, {
            scenarioName,
            status,
            updatedAt: Date.now(),
            message: message && message.trim().length > 0 ? message.trim() : undefined,
            runLogPath: normalizedRunLogPath
        });
        if (status === 'running') {
            this.setActiveTrackedRunForScenario(runtimeKey, undefined, { refreshHighlights: false, notifyWebview: false });
            this.stopLiveRunLogWatcher(runtimeKey, {
                disposeChannel: true
            });
            this.clearRunningFeatureStepHighlight(runtimeKey);
            this.clearFailedFeatureStepHighlight(runtimeKey);
            this.startFeatureStepTracker(
                runtimeKey,
                scenarioName,
                normalizedRunLogPath,
                this.getScenarioBuildArtifact(scenarioName, runtimeKey)?.featurePath
            );
        } else {
            this.stopLiveRunLogWatcher(runtimeKey, {
                appendMessage: this.t('Live run log watcher stopped for "{0}".', scenarioName)
            });
            const trackedRunSelected = this.isTrackedRunSelectedForScenario(runtimeKey);
            if (!trackedRunSelected) {
                if (status === 'failed') {
                    this.captureFailedStepHighlight(runtimeKey, scenarioName, normalizedRunLogPath);
                } else {
                    this.clearFailedFeatureStepHighlight(runtimeKey);
                }
            }
            this.stopFeatureStepTracker(runtimeKey, { preserveHighlight: true });
            if (trackedRunSelected) {
                this.refreshScenarioHighlightsBySelectedRunSource(runtimeKey);
            }
        }
        this.sendRunArtifactsStateToWebview();
    }

    private attachRunLogToRunningScenario(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        runLogPath?: string
    ): void {
        const normalizedRunLogPath = runLogPath?.trim();
        if (!normalizedRunLogPath) {
            return;
        }

        const state = this._scenarioExecutionStates.get(scenarioKey);
        if (!state || state.status !== 'running') {
            return;
        }

        state.runLogPath = normalizedRunLogPath;
        state.updatedAt = Date.now();
        this.startFeatureStepTracker(
            scenarioKey,
            scenarioName,
            normalizedRunLogPath,
            this.getScenarioBuildArtifact(scenarioName, scenarioKey)?.featurePath
        );
        this.sendRunArtifactsStateToWebview();
    }

    private isScenarioRunInProgress(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): boolean {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        return runtimeKey ? this._scenarioExecutionStates.get(runtimeKey)?.status === 'running' : false;
    }

    private hasAnyScenarioRunsInProgress(): boolean {
        for (const executionState of this._scenarioExecutionStates.values()) {
            if (executionState.status === 'running') {
                return true;
            }
        }
        return false;
    }

    private getFeatureProgressInfo(featurePath?: string): { lineCount: number; lines: readonly string[] } | undefined {
        const normalizedPath = featurePath?.trim();
        if (!normalizedPath) {
            return undefined;
        }
        if (!fs.existsSync(normalizedPath)) {
            return undefined;
        }

        const cacheKey = this.normalizeFilePathForComparison(normalizedPath) || normalizedPath;
        try {
            const stat = fs.statSync(normalizedPath);
            const cached = this._featureLineCountCache.get(cacheKey);
            if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
                return {
                    lineCount: cached.lineCount,
                    lines: cached.lines
                };
            }

            const content = fs.readFileSync(normalizedPath, 'utf8');
            const lines = content.length > 0
                ? content.split(/\r\n|\r|\n/)
                : [];
            const lineCount = lines.length;

            const normalizedLineCount = Math.max(0, Math.floor(lineCount));
            this._featureLineCountCache.set(cacheKey, {
                lineCount: normalizedLineCount,
                lines,
                mtimeMs: stat.mtimeMs,
                size: stat.size
            });
            return {
                lineCount: normalizedLineCount,
                lines
            };
        } catch {
            const cached = this._featureLineCountCache.get(cacheKey);
            if (!cached) {
                return undefined;
            }
            return {
                lineCount: cached.lineCount,
                lines: cached.lines
            };
        }
    }

    private resolveReadableFeaturePathForTracking(
        scenarioName: string,
        scenarioKey: ScenarioRuntimeKey,
        preferredFeaturePath?: string
    ): string {
        const artifactFeaturePath = this.getScenarioBuildArtifact(scenarioName, scenarioKey)?.featurePath;
        const candidates = [preferredFeaturePath, artifactFeaturePath]
            .map(candidate => candidate?.trim() || '')
            .filter((candidate, index, all) => candidate.length > 0 && all.indexOf(candidate) === index);
        return candidates.find(candidate => Boolean(this.getFeatureProgressInfo(candidate)))
            || candidates[0]
            || '';
    }

    private isRunLogStepCompatibleWithFeature(
        featurePath: string,
        featureLineNumber: number,
        runLogLine: string
    ): boolean {
        const progressInfo = this.getFeatureProgressInfo(featurePath);
        if (!progressInfo) {
            return true;
        }
        const featureLine = progressInfo.lines[featureLineNumber - 1];
        return featureLine !== undefined
            && isRunLogStepCompatibleWithFeatureLine(runLogLine, featureLine);
    }

    private recordFeatureLineVisit(
        visitCounts: Map<string, number>,
        featurePath: string,
        featureLineNumber: number
    ): number {
        const featureKey = this.normalizeFilePathForComparison(featurePath) || featurePath;
        const visitKey = `${featureKey}:${featureLineNumber}`;
        const iteration = (visitCounts.get(visitKey) || 0) + 1;
        visitCounts.set(visitKey, iteration);
        return iteration;
    }

    private buildRunArtifactsState(): Record<string, ScenarioRunState> {
        const state: Record<string, ScenarioRunState> = {};
        this.pruneScenarioBuildArtifactsByCache();

        const catalog = this.getScenarioCatalog();
        const artifacts = this.getRuntimeArtifacts();
        const scenarioKeys = new Set<ScenarioRuntimeKey>(artifacts.keys());
        this._scenarioExecutionStates.forEach((_, scenarioKey) => scenarioKeys.add(scenarioKey));
        this._externalTrackedRunsByScenario.forEach((_, scenarioKey) => scenarioKeys.add(scenarioKey));

        for (const scenarioKey of scenarioKeys) {
            const scenarioInfo = catalog?.byUri.get(scenarioKey);
            if (scenarioInfo && !this.isMainScenario(scenarioInfo)) {
                continue;
            }

            const artifact = artifacts.get(scenarioKey);
            const scenarioName = artifact?.scenarioName || scenarioInfo?.name;
            if (!scenarioName) {
                continue;
            }
            const displayedRunState = this.getScenarioDisplayedRunState(scenarioKey, scenarioName, artifact);
            const rawRunStatus = displayedRunState.status;
            const isStale = this._staleBuiltScenarioNames.has(scenarioKey);
            const runStatus = isStale && rawRunStatus === 'failed' && displayedRunState.source !== 'tracked'
                ? 'idle'
                : rawRunStatus;
            const runLogPath = displayedRunState.runLogPath?.trim();
            const trackedRunCount = this.getTrackedRunCountForScenario(scenarioKey);
            const compiledResources = artifact?.featurePath
                ? compiledScenarioResourcesFromFeaturePath(artifact.featurePath)
                : null;
            state[scenarioKey] = {
                featurePath: artifact?.featurePath,
                compiledFeatureUri: compiledResources?.featureUri,
                scenarioFilesRootUri: compiledResources?.filesRootUri,
                jsonPath: artifact?.jsonPath,
                combinedJsonPath: artifact?.combinedJsonPath,
                stale: isStale,
                runStatus,
                runMessage: displayedRunState.message,
                runUpdatedAt: displayedRunState.updatedAt,
                activeRunLogPath: runLogPath,
                activeRunSource: displayedRunState.source,
                trackedRunCount,
                canSwitchTrackedRun: trackedRunCount > 0,
                blocksControls: displayedRunState.source !== 'tracked' && rawRunStatus === 'running',
                progressCurrentLine: displayedRunState.progressCurrentLine,
                progressTotalLines: displayedRunState.progressTotalLines,
                progressPercent: displayedRunState.progressPercent,
                progressIteration: displayedRunState.progressIteration,
                hasRunLog: rawRunStatus === 'failed'
                    && Boolean(runLogPath)
                    && fs.existsSync(runLogPath!),
                canOpenRunLog: Boolean(runLogPath),
                canWatchLiveLog: rawRunStatus === 'running'
                    && Boolean(runLogPath),
                canRun: Boolean(this._standaloneFeatureArtifacts?.has(scenarioKey) || artifact?.jsonPath || artifact?.combinedJsonPath || (artifact?.featurePath && workspaceSettings.getConfiguration('kotTestToolkit').get<string>('runVanessa.commandTemplate')?.trim())),
                sharedScenarioNames: this.getSharedArtifactKeys(scenarioKey).map(key => artifacts.get(key)?.scenarioName).filter((name): name is string => Boolean(name))
            };
        }

        return state;
    }

    private getRunVanessaLaunchMode(): 'feature' | 'json' {
        return 'json';
    }

    private readStoredScenarioCustomInfobasePaths(): {
        legacyByName: Record<string, string>;
        currentByKey: Record<ScenarioRuntimeKey, string>;
        isVersion2: boolean;
    } {
        const raw = this._context.workspaceState.get<unknown>(
            PhaseSwitcherProvider.runVanessaCustomInfobaseCacheKey,
            {}
        );
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return { legacyByName: {}, currentByKey: {}, isVersion2: false };
        }

        const candidate = raw as Partial<ScenarioCustomInfobaseStorageV2>;
        if (candidate.version === 2
            && candidate.byKey
            && typeof candidate.byKey === 'object'
            && !Array.isArray(candidate.byKey)) {
            const currentByKey: Record<ScenarioRuntimeKey, string> = {};
            for (const [key, value] of Object.entries(candidate.byKey)) {
                if (key.trim() && typeof value === 'string' && value.trim()) {
                    currentByKey[key.trim()] = value.trim();
                }
            }
            return { legacyByName: {}, currentByKey, isVersion2: true };
        }

        const legacyByName: Record<string, string> = {};
        for (const [name, value] of Object.entries(raw)) {
            if (name.trim() && typeof value === 'string' && value.trim()) {
                legacyByName[name.trim()] = value.trim();
            }
        }
        return { legacyByName, currentByKey: {}, isVersion2: false };
    }

    private async getScenarioCustomInfobasePaths(): Promise<Record<ScenarioRuntimeKey, string>> {
        const stored = this.readStoredScenarioCustomInfobasePaths();
        if (stored.isVersion2) {
            return stored.currentByKey;
        }
        const catalog = await this.ensureFreshScenarioCatalog();
        const launchableCatalog = buildScenarioCatalog(catalog.all.filter(scenario => this.isMainScenario(scenario)));
        const migrated = migrateLegacyScenarioValues(
            launchableCatalog,
            stored.legacyByName,
            stored.currentByKey
        );
        await this._context.workspaceState.update(
            PhaseSwitcherProvider.runVanessaCustomInfobaseCacheKey,
            { version: 2, byKey: migrated } satisfies ScenarioCustomInfobaseStorageV2
        );
        return migrated;
    }

    private async getScenarioCustomInfobasePath(scenarioKey: ScenarioRuntimeKey): Promise<string | undefined> {
        const map = await this.getScenarioCustomInfobasePaths();
        return map[scenarioKey]?.trim() || undefined;
    }

    private async saveScenarioCustomInfobasePath(
        scenarioKey: ScenarioRuntimeKey,
        infobasePath: string
    ): Promise<void> {
        const trimmedKey = scenarioKey.trim();
        const trimmedPath = infobasePath.trim();
        if (!trimmedKey || !trimmedPath) {
            return;
        }
        const map = await this.getScenarioCustomInfobasePaths();
        map[trimmedKey] = trimmedPath;
        await this._context.workspaceState.update(
            PhaseSwitcherProvider.runVanessaCustomInfobaseCacheKey,
            { version: 2, byKey: map } satisfies ScenarioCustomInfobaseStorageV2
        );
    }

    private captureScenarioCustomInfobasePathsForRename(
        catalog: ScenarioCatalog | null
    ): Record<ScenarioRuntimeKey, string> | null {
        const stored = this.readStoredScenarioCustomInfobasePaths();
        if (stored.isVersion2) {
            return stored.currentByKey;
        }
        if (!catalog) {
            return null;
        }
        const launchableCatalog = buildScenarioCatalog(catalog.all.filter(scenario => this.isMainScenario(scenario)));
        return migrateLegacyScenarioValues(launchableCatalog, stored.legacyByName, {});
    }

    private async applyScenarioCustomInfobaseRenamePlan(
        paths: Readonly<Record<ScenarioRuntimeKey, string>> | null,
        plan: ScenarioRuntimeRenamePlan
    ): Promise<void> {
        if (!paths) {
            return;
        }
        const affected = [...plan.remappedKeys.keys(), ...plan.removedKeys]
            .some(key => Object.prototype.hasOwnProperty.call(paths, key));
        if (!affected) {
            return;
        }
        await this._context.workspaceState.update(
            PhaseSwitcherProvider.runVanessaCustomInfobaseCacheKey,
            {
                version: 2,
                byKey: applyScenarioRuntimeRenamePlanToRecord(paths, plan)
            } satisfies ScenarioCustomInfobaseStorageV2
        );
    }

    private removeScenarioCustomInfobasePathsForUris(uris: readonly vscode.Uri[]): void {
        const stored = this.readStoredScenarioCustomInfobasePaths();
        if (stored.isVersion2) {
            let changed = false;
            for (const scenarioKey of Object.keys(stored.currentByKey)) {
                let scenarioUri: vscode.Uri;
                try {
                    scenarioUri = vscode.Uri.parse(scenarioKey);
                } catch {
                    continue;
                }
                const matches = uris.some(uri => this.areUrisEqual(uri, scenarioUri)
                    || (uri.scheme === 'file'
                        && scenarioUri.scheme === 'file'
                        && this.isPathInside(uri.fsPath, scenarioUri.fsPath)));
                if (matches) {
                    delete stored.currentByKey[scenarioKey];
                    changed = true;
                }
            }
            if (changed) {
                void this._context.workspaceState.update(
                    PhaseSwitcherProvider.runVanessaCustomInfobaseCacheKey,
                    { version: 2, byKey: stored.currentByKey } satisfies ScenarioCustomInfobaseStorageV2
                );
            }
            return;
        }

        const catalog = this.getScenarioCatalog();
        if (!catalog) {
            return;
        }
        const namesToRemove = new Set(
            catalog.all
                .filter(scenario => uris.some(uri => this.areUrisEqual(uri, scenario.yamlFileUri)
                    || (uri.scheme === 'file'
                        && scenario.yamlFileUri.scheme === 'file'
                        && this.isPathInside(uri.fsPath, scenario.yamlFileUri.fsPath))))
                .map(scenario => scenario.name)
        );
        let changed = false;
        for (const name of namesToRemove) {
            if (Object.prototype.hasOwnProperty.call(stored.legacyByName, name)) {
                delete stored.legacyByName[name];
                changed = true;
            }
        }
        if (changed) {
            void this._context.workspaceState.update(
                PhaseSwitcherProvider.runVanessaCustomInfobaseCacheKey,
                stored.legacyByName
            );
        }
    }

    private resolveScenarioLaunchTarget(
        scenarioName: string,
        artifact: ScenarioBuildArtifact,
        preferredKind?: 'feature' | 'json',
        showWarnings: boolean = true
    ): { targetKind: 'feature' | 'json'; targetPath: string } | null {
        const template = workspaceSettings.getConfiguration('kotTestToolkit').get<string>('runVanessa.commandTemplate')?.trim();
        if (!artifact.jsonPath && !artifact.combinedJsonPath && !template) {
            if (showWarnings) { kotUi.showWarningMessage(this.t('This build contains feature files only. Enable CreateJson or configure a Vanessa command template to run it.')); }
            return null;
        }
        const primaryKind = preferredKind || this.getRunVanessaLaunchMode();
        let targetKind: 'feature' | 'json' = primaryKind;
        let targetPath = primaryKind === 'json'
            ? (artifact.combinedJsonPath || artifact.jsonPath)
            : artifact.featurePath;

        if (!targetPath) {
            if (primaryKind === 'json' && artifact.featurePath) {
                targetKind = 'feature';
                targetPath = artifact.featurePath;
                if (showWarnings) {
                    kotUi.showWarningMessage(
                        this.t('JSON artifact for "{0}" was not found. Falling back to feature file.', scenarioName)
                    );
                }
            } else if (primaryKind === 'feature' && (artifact.combinedJsonPath || artifact.jsonPath)) {
                targetKind = 'json';
                targetPath = artifact.combinedJsonPath || artifact.jsonPath;
                if (showWarnings) {
                    kotUi.showWarningMessage(
                        this.t('Feature artifact for "{0}" was not found. Falling back to json file.', scenarioName)
                    );
                }
            }
        }

        if (!targetPath) {
            if (showWarnings) {
                kotUi.showWarningMessage(this.t('No launchable artifact found for scenario "{0}".', scenarioName));
            }
            return null;
        }

        return {
            targetKind,
            targetPath
        };
    }

    public sendDemoModeToWebview(): void {
        if (!this._view?.webview) {
            return;
        }
        this._view.webview.postMessage({ command: 'enableDemoMode' });
    }

    public async showDemoStatePickerForScenario(): Promise<void> {
        if (!this._view?.webview) {
            return;
        }
        const scenarioItems: ScenarioArtifactQuickPickItem[] = this.getMainScenariosFromCatalog()
            .map(info => ({
                label: info.name,
                description: info.relativePath,
                scenarioKey: getScenarioRuntimeKey(info)
            }))
            .sort((left, right) => left.label.localeCompare(right.label)
                || (left.description ?? '').localeCompare(right.description ?? ''));
        if (scenarioItems.length === 0) {
            kotUi.showWarningMessage(this.t('No scenarios loaded in Test Manager'));
            return;
        }
        const scenarioPick = await kotUi.showQuickPick(scenarioItems, {
            placeHolder: this.t('Select scenario')
        });
        if (!scenarioPick) {
            return;
        }
        const stateItems: vscode.QuickPickItem[] = [
            { label: 'passed',           description: this.t('Green run button') },
            { label: 'passed-stale',     description: this.t('Yellow run button (stale build)') },
            { label: 'failed',           description: this.t('Error run button') },
            { label: 'running-internal', description: this.t('Spinner only, no run button') },
            { label: 'running-tracked',  description: this.t('Spinner + run button (external log)') },
            { label: 'idle-ready',       description: this.t('Run button, no status (built, not run)') },
            { label: 'idle-no-button',   description: this.t('No run button (not built)') },
        ];
        const statePick = await kotUi.showQuickPick(stateItems, {
            placeHolder: this.t('Select demo state for: {0}', scenarioPick.label)
        });
        if (!statePick) {
            return;
        }
        this._view.webview.postMessage({
            command: 'setDemoState',
            key: scenarioPick.scenarioKey,
            name: scenarioPick.label,
            stateKey: statePick.label
        });
    }

    private sendRunArtifactsStateToWebview(): void {
        this.publishScenarioArtifactChanges();
        if (!this._view?.webview) {
            return;
        }

        const webview = this._view.webview;
        const runArtifacts = this.buildRunArtifactsState();
        const signature = JSON.stringify(runArtifacts);
        if (webview === this._lastRunArtifactsWebview && signature === this._lastRunArtifactsSignature) { return; }
        this._lastRunArtifactsWebview = webview; this._lastRunArtifactsSignature = signature;
        void Promise.resolve(webview.postMessage({
            command: 'updateRunArtifactsState',
            runArtifacts
        })).then(delivered => {
            if (delivered === false && webview === this._lastRunArtifactsWebview && signature === this._lastRunArtifactsSignature) { this._lastRunArtifactsSignature = undefined; }
        }, () => {
            if (webview === this._lastRunArtifactsWebview && signature === this._lastRunArtifactsSignature) { this._lastRunArtifactsSignature = undefined; }
        });
    }

    private publishScenarioArtifactChanges(): void {
        const signature = [...this._scenarioBuildArtifacts.entries()]
            .map(([scenarioKey, artifact]) => [
                scenarioKey,
                artifact.featurePath?.trim() ?? '',
                artifact.jsonPath?.trim() ?? '',
                this._staleBuiltScenarioNames.has(scenarioKey) ? 'stale' : 'current'
            ].join('\0'))
            .sort()
            .join('\n');
        if (signature === this._publishedScenarioArtifactSignature) {
            return;
        }
        this._publishedScenarioArtifactSignature = signature;
        this._onDidChangeScenarioArtifacts.fire();
        void this.sendScenarioAttachmentSearchPathsToWebview();
    }

    private clearScenarioRunArtifactsAndNotify(): void {
        this._scenarioBuildArtifacts.clear();
        this.updateStandaloneCompiledExclusions();
        this._staleBuiltScenarioNames.clear();
        this.clearCompiledScenarioExecutionStates();
        if (!this._standaloneFeatureArtifacts?.size) {
            this.stopAllTrackedRunLogWatchers();
            this.disposeAllLiveRunLogWatchers();
        }
        this.sendRunArtifactsStateToWebview();
    }

    private updateStandaloneCompiledExclusions(): void {
        this._standaloneFeatureService?.setCompiledFeaturePaths(
            [...this._scenarioBuildArtifacts.values()].flatMap(artifact => artifact.featurePath ? [artifact.featurePath] : [])
        );
    }

    private normalizeScenarioLookupKey(value: string): string {
        return value
            .toLowerCase()
            .replace(/\.(feature|json)$/i, '')
            .replace(/[\s_-]+/g, '')
            .replace(/[^a-z0-9а-яё]/gi, '');
    }

    private tryResolveScenarioByName(
        candidate: string,
        exactNamesByLowercase: Map<string, string>,
        normalizedNames: Map<string, string[]>
    ): string | null {
        const trimmed = candidate.trim();
        if (!trimmed) {
            return null;
        }

        const exact = exactNamesByLowercase.get(trimmed.toLowerCase());
        if (exact) {
            return exact;
        }

        const normalizedKey = this.normalizeScenarioLookupKey(trimmed);
        if (!normalizedKey) {
            return null;
        }
        const normalizedMatches = normalizedNames.get(normalizedKey);
        if (normalizedMatches && normalizedMatches.length === 1) {
            return normalizedMatches[0];
        }

        return null;
    }

    private async extractFeatureTitleCandidate(featureFileUri: vscode.Uri): Promise<string | null> {
        try {
            const content = Buffer.from(await vscode.workspace.fs.readFile(featureFileUri)).toString('utf-8');
            const lines = content.split(/\r\n|\r|\n/).slice(0, 64);
            for (const line of lines) {
                const match = line.match(/^\s*(?:Feature|Функционал)\s*:\s*(.+?)\s*$/i);
                if (match?.[1]) {
                    return match[1].trim();
                }
            }
        } catch (error) {
            console.warn(`[PhaseSwitcherProvider] Failed to parse feature title from ${featureFileUri.fsPath}:`, error);
        }
        return null;
    }

    private async resolveScenarioNameForFeatureArtifact(
        featureFileUri: vscode.Uri,
        exactNamesByLowercase: Map<string, string>,
        normalizedNames: Map<string, string[]>
    ): Promise<string | null> {
        const baseName = path.basename(featureFileUri.fsPath, path.extname(featureFileUri.fsPath));
        const resolvedByName = this.tryResolveScenarioByName(baseName, exactNamesByLowercase, normalizedNames);
        if (resolvedByName) {
            return resolvedByName;
        }

        const featureTitle = await this.extractFeatureTitleCandidate(featureFileUri);
        if (!featureTitle) {
            return null;
        }

        return this.tryResolveScenarioByName(featureTitle, exactNamesByLowercase, normalizedNames);
    }

    private wasScenarioArtifactRebuiltSince(
        previousArtifact: ScenarioBuildArtifact | undefined,
        nextArtifact: ScenarioBuildArtifact
    ): boolean {
        if (!previousArtifact) {
            return true;
        }

        if ((previousArtifact.featurePath || '') !== (nextArtifact.featurePath || '')
            || (previousArtifact.jsonPath || '') !== (nextArtifact.jsonPath || '')) {
            return true;
        }

        const artifactPaths = [
            nextArtifact.featurePath?.trim(),
            nextArtifact.jsonPath?.trim()
        ].filter((candidate): candidate is string => !!candidate);

        for (const artifactPath of artifactPaths) {
            try {
                if (!fs.existsSync(artifactPath)) {
                    continue;
                }
                if (fs.statSync(artifactPath).mtimeMs > previousArtifact.builtAt) {
                    return true;
                }
            } catch {
                // Ignore fs errors and continue checking other artifact paths.
            }
        }

        return false;
    }

    private async updateScenarioBuildArtifacts(
        featureFiles: vscode.Uri[],
        buildRootUri: vscode.Uri,
        enabledKeyByName?: Readonly<Record<string, ScenarioRuntimeKey>>,
        discoveredJsonFiles?: vscode.Uri[]
    ): Promise<ReadonlySet<ScenarioRuntimeKey>> {
        featureFiles = featureFiles.filter(uri => !isVanessaRunFeatureCopy(uri.fsPath));
        const previousArtifacts = this._scenarioBuildArtifacts;
        const staleScenarioKeysBeforeBuild = new Set<ScenarioRuntimeKey>(this._staleBuiltScenarioNames);
        this.pruneScenarioBuildArtifactsByCache();
        const catalog = this.getScenarioCatalog();
        if (!catalog || catalog.all.length === 0) {
            this._scenarioBuildArtifacts.clear();
            this.updateStandaloneCompiledExclusions();
            this._staleBuiltScenarioNames.clear();
            this.clearCompiledScenarioExecutionStates();
            return new Set();
        }
        if (featureFiles.length === 0) {
            this._scenarioBuildArtifacts.clear();
            this.updateStandaloneCompiledExclusions();
            this._staleBuiltScenarioNames.clear();
            this.clearCompiledScenarioExecutionStates();
            return new Set();
        }

        const exactNamesByLowercase = new Map<string, string>();
        const normalizedNames = new Map<string, string[]>();
        const lowercaseNames = new Map<string, string[]>();
        const scenarioNamesForAssociation = [...new Set([
            ...Object.keys(enabledKeyByName ?? {}),
            ...[...catalog.byName.entries()]
                .filter(([, definitions]) => definitions.length === 1)
                .map(([scenarioName]) => scenarioName)
        ])];
        for (const scenarioName of scenarioNamesForAssociation) {
            const lower = scenarioName.toLowerCase();
            const lowercaseBucket = lowercaseNames.get(lower) ?? [];
            lowercaseBucket.push(scenarioName);
            lowercaseNames.set(lower, lowercaseBucket);

            const normalized = this.normalizeScenarioLookupKey(scenarioName);
            if (!normalized) {
                continue;
            }
            const bucket = normalizedNames.get(normalized) || [];
            bucket.push(scenarioName);
            normalizedNames.set(normalized, bucket);
        }
        for (const [lowercaseName, names] of lowercaseNames) {
            if (names.length === 1) {
                exactNamesByLowercase.set(lowercaseName, names[0]);
            }
        }

        const nextArtifacts = new Map<ScenarioRuntimeKey, ScenarioBuildArtifact>();
        const featureStemToScenarioKeys = new Map<string, ScenarioRuntimeKey[]>();
        const builtAt = Date.now();
        const stem = (file: string) => path.resolve(path.dirname(file), path.basename(file, path.extname(file)));

        for (const featureFileUri of featureFiles) {
            let content = '';
            let mainUids: readonly string[] = [];
            try {
                content = await fs.promises.readFile(featureFileUri.fsPath, 'utf8');
                mainUids = parseCompilerSourceMap(await fs.promises.readFile(stem(featureFileUri.fsPath) + '.str', 'utf8'))?.mainScenarioUids ?? [];
            } catch { /* Older compiler outputs can omit the optional source map. */ }
            const processCodes = extractCompilerFeatureProcessCodes(content);
            const uids = new Set([...extractCompilerFeatureScenarioUids(content), ...mainUids].map(uid => uid.toLowerCase()));
            // Process bodies carry scenario tags too; the process header takes priority.
            let members = processCodes.length
                ? catalog.all.filter(info => info.kind === 'process' && processCodes.includes(info.processCode || info.scenarioCode || ''))
                : catalog.all.filter(info => info.kind !== 'process' && info.uid && uids.has(info.uid.toLowerCase()));
            // Reject ambiguous identifiers rather than binding an unrelated source.
            members = members.filter(info => members.filter(candidate => processCodes.length
                ? (candidate.processCode || candidate.scenarioCode) === (info.processCode || info.scenarioCode) : candidate.uid?.toLowerCase() === info.uid?.toLowerCase()).length === 1);
            if (!members.length) {
                const scenarioName = await this.resolveScenarioNameForFeatureArtifact(featureFileUri, exactNamesByLowercase, normalizedNames);
                const key = scenarioName && (enabledKeyByName?.[scenarioName] || resolveUniqueRuntimeKeyByName(catalog, scenarioName));
                const info = key ? catalog.byUri.get(key) : undefined;
                if (info) { members = [info]; }
            }
            const keys: ScenarioRuntimeKey[] = [];
            for (const info of members) {
                const scenarioKey = getScenarioRuntimeKey(info);
                const artifact = nextArtifacts.get(scenarioKey) ?? { scenarioKey, scenarioName: info.name, sourceUri: info.yamlFileUri, builtAt };
                artifact.featurePath = featureFileUri.fsPath;
                nextArtifacts.set(scenarioKey, artifact);
                keys.push(scenarioKey);
            }
            featureStemToScenarioKeys.set(stem(featureFileUri.fsPath), keys);
        }

        let jsonFiles = discoveredJsonFiles;
        if (!jsonFiles) {
            try {
                const discoveredArtifacts = await collectScenarioArtifactPaths(buildRootUri.fsPath);
                jsonFiles = discoveredArtifacts.jsonPaths.map(vscode.Uri.file);
            } catch (error) {
                console.warn('[PhaseSwitcherProvider] Failed to discover json artifacts:', error);
                jsonFiles = [];
            }
        }

        for (const jsonFileUri of jsonFiles) {
            const jsonFileName = path.basename(jsonFileUri.fsPath, '.json');
            if (jsonFileName.toLowerCase() === 'yaml_parameters' || this.isCombinedScenarioJsonArtifactPath(jsonFileUri.fsPath)) {
                continue;
            }

            let scenarioKeys = featureStemToScenarioKeys.get(stem(jsonFileUri.fsPath)) ?? [];
            if (!scenarioKeys.length) {
                const scenarioName = this.tryResolveScenarioByName(jsonFileName, exactNamesByLowercase, normalizedNames);
                const key = scenarioName && (enabledKeyByName?.[scenarioName] || resolveUniqueRuntimeKeyByName(catalog, scenarioName));
                if (key) { scenarioKeys = [key]; }
            }
            for (const scenarioKey of scenarioKeys) {
                const info = catalog.byUri.get(scenarioKey);
                if (!info) { continue; }
                const artifact = nextArtifacts.get(scenarioKey) ?? { scenarioKey, scenarioName: info.name, sourceUri: info.yamlFileUri, builtAt };
                artifact.jsonPath = jsonFileUri.fsPath;
                nextArtifacts.set(scenarioKey, artifact);
            }
        }

        for (const artifact of nextArtifacts.values()) {
            const sourceJsonPath = artifact.jsonPath?.trim();
            if (!sourceJsonPath) {
                continue;
            }
            const combinedJsonPath = this.getCombinedScenarioJsonArtifactPath(sourceJsonPath);
            if (fs.existsSync(combinedJsonPath)) {
                artifact.combinedJsonPath = combinedJsonPath;
            }
        }

        const rebuiltScenarioKeys = new Set<ScenarioRuntimeKey>();
        for (const [scenarioKey, artifact] of nextArtifacts) {
            if (this.wasScenarioArtifactRebuiltSince(previousArtifacts.get(scenarioKey), artifact)) {
                rebuiltScenarioKeys.add(scenarioKey);
            }
        }

        this._scenarioBuildArtifacts = nextArtifacts;
        this.updateStandaloneCompiledExclusions();
        if (rebuiltScenarioKeys.size > 0) {
            this.clearFeatureStepHighlightsForScenarios(rebuiltScenarioKeys);
        }
        // Rebuilt stale scenarios should return to neutral run state (play icon).
        // This mirrors the behavior already used for previously passed scenarios.
        for (const scenarioKey of staleScenarioKeysBeforeBuild) {
            if (nextArtifacts.has(scenarioKey) && this._scenarioExecutionStates.get(scenarioKey)?.status !== 'running') {
                this._scenarioExecutionStates.delete(scenarioKey);
                this.clearFailedFeatureStepHighlight(scenarioKey);
            }
        }
        for (const scenarioKey of Array.from(this._scenarioExecutionStates.keys())) {
            if (!nextArtifacts.has(scenarioKey) && !this._standaloneFeatureArtifacts?.has(scenarioKey)) {
                this._scenarioExecutionStates.delete(scenarioKey);
                this.clearFailedFeatureStepHighlight(scenarioKey);
                this.clearTrackedRunLogWatchersForScenario(scenarioKey);
            }
        }
        for (const scenarioKey of Array.from(this._scenarioLastLaunchContexts.keys())) {
            if (!nextArtifacts.has(scenarioKey) && !this._standaloneFeatureArtifacts?.has(scenarioKey)) {
                this._scenarioLastLaunchContexts.delete(scenarioKey);
            }
        }
        this._staleBuiltScenarioNames = new Set(
            [...staleScenarioKeysBeforeBuild].filter(scenarioKey =>
                nextArtifacts.has(scenarioKey) && !rebuiltScenarioKeys.has(scenarioKey)
            )
        );
        return rebuiltScenarioKeys;
    }

    private quoteForShell(value: string): string {
        if (process.platform === 'win32') {
            return `"${value.replace(/"/g, '""')}"`;
        }
        return `'${value.replace(/'/g, `'\\''`)}'`;
    }

    private applyCommandTemplate(template: string, values: Record<string, string>): string {
        let command = template;
        for (const [key, value] of Object.entries(values)) {
            const placeholder = new RegExp(`\\$\\{${key}\\}`, 'g');
            command = command.replace(placeholder, value);
        }
        return command;
    }

    private resolvePathFromWorkspaceSetting(rawPath: string, workspaceRootPath: string): string {
        return resolveWorkspaceSettingPath(rawPath, workspaceRootPath, path);
    }

    private isCombinedScenarioJsonArtifactPath(filePath: string): boolean {
        return path.basename(filePath).toLowerCase().endsWith('.combined.json');
    }

    private getCombinedScenarioJsonArtifactPath(jsonPath: string): string {
        const ext = path.extname(jsonPath) || '.json';
        const baseName = path.basename(jsonPath, ext);
        return path.join(path.dirname(jsonPath), `${baseName}.combined${ext}`);
    }

    private async createCombinedScenarioJsonArtifact(
        scenarioName: string,
        sourceJsonPath: string,
        workspaceRootPath: string
    ): Promise<string | null> {
        if (!sourceJsonPath || !fs.existsSync(sourceJsonPath)) {
            return null;
        }

        const combinedJsonPath = this.getCombinedScenarioJsonArtifactPath(sourceJsonPath);
        const overlay = await this.loadVanessaLaunchOverlayParameters();
        const sourceJsonRaw = await fs.promises.readFile(sourceJsonPath, 'utf8');

        let nextJsonText = sourceJsonRaw;
        try {
            let parsedJson = JSON.parse(sourceJsonRaw) as JsonValue;
            if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
                parsedJson = applyAdditionalVanessaParameters(parsedJson, overlay.additionalParameters).value;
                parsedJson = applyGlobalVanessaVariables(parsedJson, overlay.globalVariables).value;
                nextJsonText = JSON.stringify(parsedJson, null, 2);
            }
        } catch {
            // Keep raw JSON text if parsing failed; original artifact remains the source of truth.
        }

        nextJsonText = await this.prepareVanessaRuntimeJsonText(nextJsonText, combinedJsonPath, scenarioName, workspaceRootPath);
        let currentJsonText: string | undefined;
        try {
            currentJsonText = await fs.promises.readFile(combinedJsonPath, 'utf8');
        } catch (error: any) {
            if (error?.code !== 'ENOENT') { throw error; }
        }
        if (currentJsonText !== nextJsonText) {
            await fs.promises.writeFile(combinedJsonPath, nextJsonText, 'utf8');
        }
        return combinedJsonPath;
    }

    private async ensureCombinedScenarioJsonArtifacts(
        workspaceRootPath: string,
        outputChannel?: vscode.OutputChannel
    ): Promise<void> {
        let updatedCount = 0;
        const combinedBySource = new Map<string, string | undefined>();
        for (const artifact of this._scenarioBuildArtifacts.values()) {
            const scenarioName = artifact.scenarioName;
            const sourceJsonPath = artifact.jsonPath?.trim();
            if (sourceJsonPath && combinedBySource.has(sourceJsonPath)) {
                artifact.combinedJsonPath = combinedBySource.get(sourceJsonPath);
                continue;
            }
            if (!sourceJsonPath || !fs.existsSync(sourceJsonPath)) {
                artifact.combinedJsonPath = undefined;
                continue;
            }

            try {
                const combinedJsonPath = await this.createCombinedScenarioJsonArtifact(
                    scenarioName,
                    sourceJsonPath,
                    workspaceRootPath
                );
                if (combinedJsonPath) {
                    artifact.combinedJsonPath = combinedJsonPath;
                    updatedCount += 1;
                }
            } catch (error: any) {
                artifact.combinedJsonPath = undefined;
                if (outputChannel) {
                    this.outputAdvanced(
                        outputChannel,
                        this.t(
                            'Failed to generate combined Vanessa JSON for scenario "{0}": {1}',
                            scenarioName,
                            error?.message || String(error)
                        )
                    );
                }
            }
            if (sourceJsonPath) { combinedBySource.set(sourceJsonPath, artifact.combinedJsonPath); }
        }

        if (updatedCount > 0 && outputChannel) {
            this.outputInfo(
                outputChannel,
                this.t('Generated combined Vanessa JSON for {0} scenario(s).', String(updatedCount))
            );
        }
    }

    private collectVanessaInfobaseCandidates(
        node: any,
        pointer: Array<string | number> = [],
        result: VanessaInfobaseCandidate[] = []
    ): VanessaInfobaseCandidate[] {
        if (Array.isArray(node)) {
            node.forEach((item, index) => {
                this.collectVanessaInfobaseCandidates(item, [...pointer, index], result);
            });
            return result;
        }

        if (!node || typeof node !== 'object') {
            return result;
        }

        for (const [key, value] of Object.entries(node)) {
            const nextPointer = [...pointer, key];
            if (typeof value === 'string') {
                const parsedConnection = parseInfobaseConnectionString(value);
                if (parsedConnection) {
                    const extractedPath = parsedConnection.kind === 'file'
                        ? parsedConnection.filePath
                        : buildInfobaseConnectionArgument(parsedConnection, { trailingSemicolon: true });
                    result.push({
                        pointer: nextPointer,
                        value,
                        extractedPath,
                        isConnectionString: true
                    });
                } else {
                    const keyLower = key.toLowerCase();
                    const isPathLikeKey = keyLower.includes('infobase') || keyLower.includes('dbfolder') ||
                        ['путькинфобазе', 'testclientdbpath', 'testclientdb'].includes(keyLower);
                    if (isPathLikeKey && /[\\/]/.test(value)) {
                        const normalized = value.trim().replace(/[\\/]+$/, '');
                        if (normalized) {
                            result.push({
                                pointer: nextPointer,
                                value,
                                extractedPath: normalized,
                                isConnectionString: false
                            });
                        }
                    }
                }
            } else if (value && typeof value === 'object') {
                this.collectVanessaInfobaseCandidates(value, nextPointer, result);
            }
        }

        return result;
    }

    private patchConnectionStringFilePath(rawValue: string, nextPath: string): string {
        if (parseInfobaseConnectionString(nextPath)) { return nextPath; }
        if (!/File\s*=/iu.test(rawValue)) { return buildFileInfobaseConnectionArgument(nextPath, { trailingSemicolon: true }); }
        return rawValue.replace(
            /(File\s*=\s*)("([^"]+)"|([^;]+))/i,
            (_full, prefix, captured) => {
                const quoted = String(captured || '').trim().startsWith('"');
                return `${prefix}${quoted ? `"${nextPath}"` : nextPath}`;
            }
        );
    }

    private async loadVanessaLaunchOverlayParameters(): Promise<VanessaLaunchOverlayParameters> {
        try {
            const { YamlParametersManager } = await import('./yamlParametersManager.js');
            const manager = YamlParametersManager.getInstance(this._context);
            const normalize = (params: readonly AdditionalLaunchVanessaParameter[]): AdditionalLaunchVanessaParameter[] => params
                .map(item => ({
                    key: String(item.key || '').trim(),
                    value: String(item.value ?? ''),
                    overrideExisting: Boolean(item.overrideExisting),
                    ...(item.jsonValue ? { jsonValue: true } : {}),
                    ...(item.valueKind ? { valueKind: item.valueKind } : {}),
                    ...(item.aliases?.length ? { aliases: item.aliases } : {})
                }))
                .filter(item => item.key.length > 0);

            const additionalParameters = normalize(await manager.loadAdditionalVanessaParameters());
            const globalVariables = normalize(await manager.loadGlobalVanessaVariables());
            return { additionalParameters, globalVariables };
        } catch (error) {
            console.warn('[PhaseSwitcherProvider] Failed to load additional Vanessa parameters:', error);
            return { additionalParameters: [], globalVariables: [] };
        }
    }

    private getVanessaStatusFileKeySet(): Set<string> {
        return new Set([
            'logpath',
            'scenariooutfile',
            'vanessastatusfile',
            'statusfile',
            'путькфайлудлявыгрузкистатусавыполнениясценариев',
            'путькфайлудлявыгрузкистатусавыполнениясценария'
        ]);
    }

    private getVanessaLogFileKeySet(): Set<string> {
        return new Set([
            'textlogname',
            'scenariologfile',
            'vanessalogfile',
            'logfile',
            'имяфайлалогвыполнениясценариев',
            'имяфайлалогвыполнениясценария',
            'имяфайлалогавыполнениясценариев',
            'имяфайлалогавыполнениясценария',
            'путькфайлулогавыполнениясценариев'
        ]);
    }

    private collectStringPointersByKeySet(
        node: any,
        keySet: Set<string>,
        pointer: Array<string | number> = [],
        result: JsonStringPointerCandidate[] = []
    ): JsonStringPointerCandidate[] {
        if (Array.isArray(node)) {
            node.forEach((item, index) => {
                this.collectStringPointersByKeySet(item, keySet, [...pointer, index], result);
            });
            return result;
        }

        if (!node || typeof node !== 'object') {
            return result;
        }

        for (const [key, value] of Object.entries(node)) {
            const nextPointer = [...pointer, key];
            if (typeof value === 'string' && keySet.has(key.toLowerCase())) {
                result.push({
                    pointer: nextPointer,
                    key,
                    value
                });
            }
            if (value && typeof value === 'object') {
                this.collectStringPointersByKeySet(value, keySet, nextPointer, result);
            }
        }

        return result;
    }

    private toPortablePath(value: string): string {
        return value.replace(/\\/g, '/');
    }

    private resolveVanessaRuntimeDirectory(workspaceRootPath: string, jsonPath?: string): string {
        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const configuredRuntimeDir = (config.get<string>('runVanessa.runtimeDirectory') || '').trim();
        if (configuredRuntimeDir.length > 0) {
            return path.resolve(this.resolvePathFromWorkspaceSetting(configuredRuntimeDir, workspaceRootPath));
        }

        if (workspaceRootPath.trim().length > 0) {
            return path.resolve(path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'vanessa'));
        }

        if (jsonPath && jsonPath.trim().length > 0) {
            return path.resolve(path.join(path.dirname(jsonPath), '_vanessa_runtime'));
        }

        return path.resolve(path.join(process.cwd(), '.vscode', 'kot-runtime', 'vanessa'));
    }

    private async ensureUniqueVanessaRuntimePathsInJson(
        jsonPath: string,
        scenarioName: string,
        workspaceRootPath: string,
        standalone = false
    ): Promise<boolean> {
        let rawText = '';
        try {
            rawText = await fs.promises.readFile(jsonPath, 'utf8');
        } catch {
            return false;
        }

        const nextText = await this.prepareVanessaRuntimeJsonText(rawText, jsonPath, scenarioName, workspaceRootPath, standalone);
        if (nextText === rawText) { return false; }
        await fs.promises.writeFile(jsonPath, nextText, 'utf8');
        return true;
    }

    private async prepareVanessaRuntimeJsonText(
        rawText: string,
        jsonPath: string,
        scenarioName: string,
        workspaceRootPath: string,
        standalone = false
    ): Promise<string> {
        let parsedJson: any;
        try {
            parsedJson = JSON.parse(rawText);
        } catch {
            return rawText;
        }

        const launchPointer = (candidate: JsonStringPointerCandidate): boolean => !standalone
            || this.isVanessaLaunchPointer(candidate.pointer);
        const statusPointers = this.collectStringPointersByKeySet(parsedJson, this.getVanessaStatusFileKeySet()).filter(launchPointer);
        const logPointers = this.collectStringPointersByKeySet(parsedJson, this.getVanessaLogFileKeySet()).filter(launchPointer);
        if (statusPointers.length === 0 && logPointers.length === 0) {
            return rawText;
        }

        const rawBaseName = path.basename(jsonPath, '.json') || scenarioName || 'scenario';
        const safeBaseName = rawBaseName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'scenario';
        const runtimeDir = this.resolveVanessaRuntimeDirectory(workspaceRootPath, jsonPath);
        await fs.promises.mkdir(runtimeDir, { recursive: true });

        const logPath = this.toPortablePath(path.join(runtimeDir, `${safeBaseName}.log`));
        const statusPath = this.toPortablePath(path.join(runtimeDir, `${safeBaseName}.status.log`));

        let changed = false;
        for (const candidate of logPointers) {
            const current = getJsonValueAtPointer(parsedJson, candidate.pointer);
            if (typeof current === 'string' && current !== logPath) {
                parsedJson = setJsonValueAtPointer(parsedJson, candidate.pointer, logPath);
                changed = true;
            }
        }
        for (const candidate of statusPointers) {
            const current = getJsonValueAtPointer(parsedJson, candidate.pointer);
            if (typeof current === 'string' && current !== statusPath) {
                parsedJson = setJsonValueAtPointer(parsedJson, candidate.pointer, statusPath);
                changed = true;
            }
        }

        if (!changed) {
            return rawText;
        }

        return JSON.stringify(parsedJson, null, 4);
    }

    private async ensureUniqueVanessaRuntimePathsForArtifacts(
        outputChannel: vscode.OutputChannel,
        workspaceRootPath: string
    ): Promise<void> {
        let updatedCount = 0;
        const visited = new Set<string>();
        for (const artifact of this._scenarioBuildArtifacts.values()) {
            const scenarioName = artifact.scenarioName;
            const jsonPath = artifact.jsonPath;
            if (!jsonPath || visited.has(jsonPath) || !fs.existsSync(jsonPath)) {
                continue;
            }

            visited.add(jsonPath);
            try {
                const changed = await this.ensureUniqueVanessaRuntimePathsInJson(jsonPath, scenarioName, workspaceRootPath);
                if (changed) {
                    updatedCount++;
                    this.outputAdvanced(outputChannel, this.t('Patched Vanessa runtime paths in JSON: {0}', jsonPath));
                }
            } catch (error: any) {
                this.outputAdvanced(outputChannel, this.t('Failed to patch Vanessa runtime paths in JSON {0}: {1}', jsonPath, error?.message || String(error)));
            }
        }

        if (updatedCount > 0) {
            this.outputInfo(outputChannel, this.t('Updated Vanessa runtime log/status paths for {0} JSON artifact(s).', String(updatedCount)));
        }
    }

    private cleanupVanessaStatusFileBeforeRun(
        jsonPath: string,
        workspaceRootPath: string,
        outputChannel: vscode.OutputChannel
    ): void {
        let parsedJson: any;
        try {
            parsedJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch {
            return;
        }

        const statusFileRaw = this.findVanessaRuntimeString(parsedJson, this.getVanessaStatusFileKeySet(), jsonPath);
        if (!statusFileRaw) {
            return;
        }

        const statusPath = this.resolveVanessaAuxPath(statusFileRaw, workspaceRootPath, jsonPath);
        if (!fs.existsSync(statusPath)) {
            return;
        }

        try {
            fs.unlinkSync(statusPath);
            this.outputAdvanced(outputChannel, this.t('Deleted previous Vanessa status file: {0}', statusPath));
        } catch (error: any) {
            this.outputAdvanced(outputChannel, this.t('Failed to delete previous Vanessa status file {0}: {1}', statusPath, error?.message || String(error)));
        }
    }

    private cleanupVanessaRunLogFileBeforeRun(
        jsonPath: string,
        workspaceRootPath: string,
        outputChannel: vscode.OutputChannel
    ): void {
        let parsedJson: any;
        try {
            parsedJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch {
            return;
        }

        const logFileRaw = this.findVanessaRuntimeString(parsedJson, this.getVanessaLogFileKeySet(), jsonPath);
        if (!logFileRaw) {
            return;
        }

        const logPath = this.resolveVanessaAuxPath(logFileRaw, workspaceRootPath, jsonPath);
        if (!fs.existsSync(logPath)) {
            return;
        }

        try {
            fs.unlinkSync(logPath);
            this.outputAdvanced(outputChannel, this.t('Deleted previous Vanessa run log file: {0}', logPath));
        } catch (error: any) {
            this.outputAdvanced(outputChannel, this.t('Failed to delete previous Vanessa run log file {0}: {1}', logPath, error?.message || String(error)));
        }
    }

    private isVanessaLaunchPointer(pointer: readonly (string | number)[]): boolean {
        const launchSections = new Set([
            ...getVanessaParameterAliases('RunningScripts'), ...getVanessaParameterAliases('TestClient'),
            ...getVanessaParameterAliases('datatestclients'), 'MainSettings', 'ОсновныеНастройки',
            'ScenarioReport', 'ОтчетПоСценариям'
        ].map(key => key.toLowerCase()));
        return pointer.slice(0, -1).every(segment => typeof segment === 'number' || launchSections.has(segment.toLowerCase()));
    }

    private findVanessaRuntimeString(node: any, keySet: Set<string>, jsonPath: string): string | null {
        if (!this._standaloneFeatureRuntimeJsonPaths?.has(path.resolve(jsonPath))) {
            return this.findFirstStringByKeySet(node, keySet);
        }
        return this.collectStringPointersByKeySet(node, keySet)
            .find(candidate => this.isVanessaLaunchPointer(candidate.pointer) && candidate.value.trim())?.value.trim() || null;
    }

    private findFirstStringByKeySet(node: any, keySet: Set<string>): string | null {
        if (!node || typeof node !== 'object') {
            return null;
        }

        if (Array.isArray(node)) {
            for (const item of node) {
                const found = this.findFirstStringByKeySet(item, keySet);
                if (found) {
                    return found;
                }
            }
            return null;
        }

        for (const [key, value] of Object.entries(node)) {
            if (typeof value === 'string' && keySet.has(key.toLowerCase())) {
                const trimmed = value.trim();
                if (trimmed) {
                    return trimmed;
                }
            }
            if (value && typeof value === 'object') {
                const found = this.findFirstStringByKeySet(value, keySet);
                if (found) {
                    return found;
                }
            }
        }
        return null;
    }

    private resolveVanessaAuxPath(rawPath: string, workspaceRootPath: string, jsonPath: string): string {
        if (path.isAbsolute(rawPath)) {
            return path.normalize(rawPath);
        }

        const jsonDirCandidate = path.resolve(path.dirname(jsonPath), rawPath);
        const workspaceCandidate = path.resolve(workspaceRootPath, rawPath);
        if (fs.existsSync(jsonDirCandidate) || !fs.existsSync(workspaceCandidate)) {
            return jsonDirCandidate;
        }
        return workspaceCandidate;
    }

    private resolveVanessaLogPathFromJson(
        jsonPath: string,
        workspaceRootPath: string
    ): string | undefined {
        let parsedJson: any;
        try {
            parsedJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        } catch {
            return undefined;
        }

        const logFileRaw = this.findVanessaRuntimeString(parsedJson, this.getVanessaLogFileKeySet(), jsonPath);
        if (!logFileRaw) {
            return undefined;
        }

        return this.resolveVanessaAuxPath(logFileRaw, workspaceRootPath, jsonPath);
    }

    private validateRunLogForFailedSummary(
        runLogPath: string,
        outputChannel: vscode.OutputChannel
    ): { ok: true } | { ok: false; message: string } {
        if (!runLogPath || !runLogPath.trim()) {
            return { ok: true };
        }
        const normalizedRunLogPath = runLogPath.trim();
        if (!fs.existsSync(normalizedRunLogPath)) {
            this.outputAdvanced(
                outputChannel,
                this.t('Run log file not found at path: {0}', normalizedRunLogPath)
            );
            return { ok: true };
        }

        let logContent = '';
        try {
            logContent = fs.readFileSync(normalizedRunLogPath, 'utf8');
        } catch {
            this.outputAdvanced(
                outputChannel,
                this.t('Failed to read run log file: {0}', normalizedRunLogPath)
            );
            return { ok: true };
        }

        const logLines = logContent.split(/\r\n|\r|\n/);
        let latestFailedSummaryLine: string | undefined;
        let latestFailedCount: number | undefined;
        for (const line of logLines) {
            const failedSummary = extractFailedSummaryFromLogLine(line);
            if (!failedSummary) {
                continue;
            }
            latestFailedSummaryLine = failedSummary.summaryLine;
            latestFailedCount = failedSummary.failedCount;
        }

        if (!latestFailedSummaryLine) {
            return { ok: true };
        }

        if (typeof latestFailedCount === 'number' && latestFailedCount <= 0) {
            return { ok: true };
        }

        const tail = logLines.slice(Math.max(0, logLines.length - 30)).join('\n').trim();
        if (tail.length > 0) {
            this.outputAdvanced(outputChannel, this.t('Last Vanessa log lines from {0}:', normalizedRunLogPath));
            if (this.isAdvancedOutputLoggingEnabled()) {
                outputChannel.appendLine(tail);
            }
        }

        return {
            ok: false,
            message: this.t(
                'Run log indicates test failure: {0} ({1})',
                normalizedRunLogPath,
                latestFailedSummaryLine
            )
        };
    }

    private validateVanessaRunLogFromJson(
        jsonPath: string,
        workspaceRootPath: string,
        outputChannel: vscode.OutputChannel
    ): { ok: true } | { ok: false; message: string } {
        const runLogPath = this.resolveVanessaLogPathFromJson(jsonPath, workspaceRootPath);
        if (!runLogPath) {
            return { ok: true };
        }
        return this.validateRunLogForFailedSummary(runLogPath, outputChannel);
    }

    private appendVanessaInfobaseAuthenticationArgs(
        args: string[],
        authentication: VanessaInfobaseAuthentication | null
    ): string[] {
        const username = (authentication?.username || '').trim();
        if (!username) {
            return [...args];
        }

        return [
            ...args,
            '/N',
            username,
            '/P',
            authentication?.password || ''
        ];
    }

    private isVanessaInfobaseAuthenticationError(message: string): boolean {
        const normalized = (message || '').toLowerCase();
        return normalized.includes('not authenticated')
            || normalized.includes('is not authenticated')
            || normalized.includes('не аутентифицирован')
            || normalized.includes('не аутентифицирован.')
            || normalized.includes('не аутентифицирована')
            || normalized.includes('не аутентифицировано')
            || normalized.includes('не прошел аутентификацию')
            || normalized.includes('пользователь информационной базы не аутентифицирован')
            || normalized.includes('аутентификац');
    }

    private async promptVanessaInfobaseAuthentication(
        initialAuthentication: VanessaInfobaseAuthentication | null,
        retryMode: boolean
    ): Promise<VanessaInfobaseAuthentication | undefined> {
        const defaultUsername = (initialAuthentication?.username || '').trim() || 'Administrator';
        const username = await kotUi.showInputBox({
            title: retryMode
                ? this.t('Infobase authentication failed. Enter infobase login')
                : this.t('Enter infobase login'),
            placeHolder: this.t('Example: Administrator'),
            value: defaultUsername,
            ignoreFocusOut: true
        });
        if (username === undefined) {
            return undefined;
        }

        const password = await kotUi.showInputBox({
            title: this.t('Enter infobase password'),
            placeHolder: this.t('Password can be empty'),
            value: initialAuthentication?.password || '',
            password: true,
            ignoreFocusOut: true
        });
        if (password === undefined) {
            return undefined;
        }

        return {
            username: username.trim() || 'Administrator',
            password
        };
    }

    private async runVanessaDesignerCommand(
        designerExePath: string,
        args: string[],
        cwd: string,
        stepTitle: string,
        outFilePath: string,
        outputChannel: vscode.OutputChannel
    ): Promise<void> {
        const effectiveArgs = [...args, '/Out', outFilePath];
        this.outputInfo(outputChannel, this.t('Target infobase step: {0}', stepTitle));
        this.outputAdvanced(
            outputChannel,
            this.t('Resolved 1C command: {0}', formatProcessCommandForDisplay(designerExePath, effectiveArgs))
        );

        await new Promise<void>((resolve, reject) => {
            let stdout = '';
            let stderr = '';

            const child = cp.spawn(designerExePath, effectiveArgs, {
                cwd,
                shell: false,
                windowsHide: true
            });

            child.stdout?.on('data', data => {
                const chunk = data.toString();
                stdout += chunk;
                outputChannel.append(chunk);
            });

            child.stderr?.on('data', data => {
                const chunk = data.toString();
                stderr += chunk;
                outputChannel.append(chunk);
            });

            child.on('error', error => reject(error));
            child.on('close', async code => {
                if (code === 0) {
                    resolve();
                    return;
                }

                let designerLog = '';
                if (fs.existsSync(outFilePath)) {
                    try {
                        designerLog = await fs.promises.readFile(outFilePath, 'utf8');
                    } catch {
                        // Ignore unreadable designer log and fall back to stdout/stderr.
                    }
                }

                const combinedOutput = `${stderr}\n${stdout}\n${designerLog}`.trim();
                const details = combinedOutput
                    ? combinedOutput.slice(-4000)
                    : this.t('<empty output>');
                reject(new Error(this.t('1C command for "{0}" exited with code {1}. Output tail: {2}', stepTitle, String(code ?? 'unknown'), details)));
            });
        });
    }

    private async runVanessaDesignerCommandWithAuthRetry(
        designerExePath: string,
        targetInfobasePath: string,
        args: string[],
        cwd: string,
        stepTitle: string,
        outFilePath: string,
        outputChannel: vscode.OutputChannel
    ): Promise<void> {
        const authCacheKey = normalizeInfobaseConnectionIdentity(targetInfobasePath);
        let authentication = this._vanessaInfobaseAuthCache.get(authCacheKey) || null;

        for (;;) {
            try {
                await this.runVanessaDesignerCommand(
                    designerExePath,
                    this.appendVanessaInfobaseAuthenticationArgs(args, authentication),
                    cwd,
                    stepTitle,
                    outFilePath,
                    outputChannel
                );
                if (authentication) {
                    this._vanessaInfobaseAuthCache.set(authCacheKey, authentication);
                } else {
                    this._vanessaInfobaseAuthCache.delete(authCacheKey);
                }
                return;
            } catch (error: any) {
                const message = error?.message || String(error);
                if (!this.isVanessaInfobaseAuthenticationError(message)) {
                    throw error;
                }

                this._vanessaInfobaseAuthCache.delete(authCacheKey);
                outputChannel.appendLine(this.t('Infobase authentication is required for target infobase preparation. Requesting credentials.'));
                const providedAuthentication = await this.promptVanessaInfobaseAuthentication(authentication, authentication !== null);
                if (!providedAuthentication) {
                    throw new Error(
                        this.t('Target infobase preparation was cancelled because infobase authentication credentials were not provided.')
                    );
                }

                authentication = providedAuthentication;
                outputChannel.appendLine(
                    this.t('Retrying target infobase preparation using user "{0}".', authentication.username)
                );
            }
        }
    }

    private resolveConfiguredFormExplorerConfigurationSourceDirectory(workspaceRootPath: string): string | null {
        const configuredPath = (workspaceSettings.getConfiguration('kotTestToolkit').get<string>('formExplorer.configurationSourceDirectory') || '').trim();
        if (!configuredPath) {
            return null;
        }

        const resolvedPath = this.resolvePathFromWorkspaceSetting(configuredPath, workspaceRootPath);
        if (!fs.existsSync(resolvedPath)) {
            return null;
        }
        return resolvedPath;
    }

    private async promptNewVanessaInfobaseLauncherName(scenarioName: string, targetInfobasePath: string): Promise<string | null> {
        const defaultBaseName = isWindowsAbsolutePath(targetInfobasePath)
            ? path.win32.basename(targetInfobasePath)
            : path.basename(targetInfobasePath);
        const defaultName = scenarioName.trim() || defaultBaseName || 'KOT Infobase';
        const input = await kotUi.showInputBox({
            title: this.t('Enter name for new infobase in 1C launcher'),
            value: defaultName,
            ignoreFocusOut: true,
            validateInput: value => {
                if (!value.trim()) {
                    return this.t('Infobase launcher name cannot be empty.');
                }
                return null;
            }
        });
        if (input === undefined) {
            return null;
        }

        const normalizedName = input.trim();
        return normalizedName || null;
    }

    private async promptNewVanessaInfobasePath(
        scenarioName: string,
        workspaceRootPath: string
    ): Promise<{ targetInfobasePath: string; launcherRegistrationName: string } | null> {
        const runtimeDirectory = this.resolveVanessaRuntimeDirectory(workspaceRootPath);
        const safeScenarioName = scenarioName.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'scenario';
        const defaultPath = path.join(runtimeDirectory, 'infobases', safeScenarioName);
        const dialogDefaultPathCandidates = [
            defaultPath,
            path.dirname(defaultPath),
            runtimeDirectory,
            workspaceRootPath
        ];
        const defaultDialogPath = dialogDefaultPathCandidates.find(candidate => {
            if (!candidate || !fs.existsSync(candidate)) {
                return false;
            }
            try {
                return fs.statSync(candidate).isDirectory();
            } catch {
                return false;
            }
        }) || workspaceRootPath;
        const { promptNewInfobaseTarget } = await loadInfobaseManager();
        const creationTarget = await promptNewInfobaseTarget(this._context, this.t.bind(this), {
            defaultName: scenarioName.trim() || safeScenarioName,
            defaultDirectoryPath: defaultDialogPath
        });
        if (!creationTarget) {
            return null;
        }

        return {
            targetInfobasePath: creationTarget.infobasePath,
            launcherRegistrationName: creationTarget.launcherRegistrationName
        };
    }

    private async promptResetExistingVanessaInfobase(
        scenarioName: string,
        targetInfobasePath: string
    ): Promise<boolean | undefined> {
        const selection = await kotUi.showQuickPick(
            [
                {
                    label: this.t('Keep current infobase contents'),
                    description: targetInfobasePath,
                    detail: this.t('Keep current data and optionally update the configuration. To restore from DT, choose Recreate infobase from scratch.'),
                    actionKey: 'keep' as const
                },
                {
                    label: this.t('Recreate infobase from scratch'),
                    description: targetInfobasePath,
                    detail: this.t('Delete all files in the selected infobase folder, create a fresh file infobase, then continue preparation.'),
                    actionKey: 'reset' as const
                }
            ],
            {
                title: this.t('Reset selected infobase for "{0}" before launch?', scenarioName),
                placeHolder: this.t('Choose whether to reuse the current infobase or recreate it from scratch.'),
                ignoreFocusOut: true
            }
        );
        if (!selection) {
            return undefined;
        }

        return selection.actionKey === 'reset';
    }

    private async resolveModelDbSettingsFilePathForLaunch(workspaceRootPath: string): Promise<string | null> {
        try {
            const { YamlParametersManager } = await import('./yamlParametersManager.js');
            const manager = YamlParametersManager.getInstance(this._context);
            const buildParameters = await manager.loadParameters();
            return resolveModelDbSettingsFilePathFromParameters(workspaceRootPath, buildParameters);
        } catch {
            return null;
        }
    }

    private async resolvePreferredRestoreDtPathForScenario(
        scenarioKey: ScenarioRuntimeKey,
        workspaceRootPath: string,
        builtDatabaseId?: string
    ): Promise<string | null> {
        try {
            // The compiled JSON identifies the exact settings used even for duplicate names.
            let etalonBaseLookupValue = builtDatabaseId?.trim();
            if (!etalonBaseLookupValue) {
                const scenarioInfo = (await this.ensureFreshScenarioCatalog()).byUri.get(scenarioKey);
                if (!scenarioInfo || !this.isMainScenario(scenarioInfo)) { return null; }
                const testConfigUri = this.resolveMainScenarioTestConfigUri(scenarioInfo);
                if (!testConfigUri) { return null; }
                const text = Buffer.from(await vscode.workspace.fs.readFile(testConfigUri)).toString('utf-8');
                const fields = parseYamlSectionFieldValues(text, 'ДанныеТеста', ['ИдентификаторБазы', 'ЭталоннаяБазаИмя']);
                etalonBaseLookupValue = fields.ИдентификаторБазы || fields.ЭталоннаяБазаИмя;
            }
            if (!etalonBaseLookupValue) {
                return null;
            }

            const modelDbSettingsFilePath = await this.resolveModelDbSettingsFilePathForLaunch(workspaceRootPath);
            if (!modelDbSettingsFilePath) {
                return null;
            }

            const etalonBases = await loadEtalonBasesFromFile(modelDbSettingsFilePath);
            const etalonBase = builtDatabaseId?.trim()
                ? etalonBases.find(base => base.databaseId.trim().toLowerCase() === builtDatabaseId.trim().toLowerCase())
                : findEtalonBaseByIdOrName(etalonBases, etalonBaseLookupValue);
            if (!etalonBase?.dtFilePath?.trim()) {
                return null;
            }

            return resolveEtalonBaseDtFilePath(modelDbSettingsFilePath, etalonBase.dtFilePath);
        } catch {
            return null;
        }
    }

    private async promptVanessaRestoreDtPath(
        scenarioName: string,
        targetInfobasePath: string,
        preferredDtPath: string | null
    ): Promise<string | null | undefined> {
        const quickPickItems: Array<{
            label: string;
            description: string;
            detail: string;
            actionKey: 'skip' | 'restoreEtalon' | 'restoreAnother';
        }> = [
            {
                label: this.t('No DT restore'),
                description: targetInfobasePath,
                detail: this.t('Use the selected infobase without restoring from DT.'),
                actionKey: 'skip'
            }
        ];

        const available = preferredDtPath && await fs.promises.stat(preferredDtPath).then(stat => stat.isFile(), () => false);
        if (preferredDtPath && available) {
            quickPickItems.unshift({
                label: this.t('Restore from etalon DT'),
                description: preferredDtPath,
                detail: this.t('Restore the selected infobase from the DT file resolved through ModelDBSettings and test.yaml.'),
                actionKey: 'restoreEtalon'
            });
        }

        const missing = preferredDtPath && !available;
        const pickFile = {
            label: missing ? this.t('Etalon DT unavailable. Choose another DT…') : this.t('Restore from another DT'),
            description: missing ? preferredDtPath : targetInfobasePath,
            detail: this.t('Choose any .dt file and restore it before Vanessa launch.'),
            actionKey: 'restoreAnother' as const
        };
        if (missing) { quickPickItems.unshift(pickFile); } else { quickPickItems.push(pickFile); }

        const selection = await kotUi.showQuickPick(quickPickItems, {
            title: this.t('Restore infobase from DT for "{0}"?', scenarioName),
            placeHolder: this.t('Choose whether to restore the selected infobase from DT before launch.'),
            ignoreFocusOut: true
        });
        if (!selection) {
            return undefined;
        }
        if (selection.actionKey === 'skip') {
            return null;
        }
        if (selection.actionKey === 'restoreEtalon') {
            return preferredDtPath || undefined;
        }

        const defaultUri = preferredDtPath && available && canUseEtalonBaseDtFileAsDefaultUri(preferredDtPath)
            ? vscode.Uri.file(preferredDtPath)
            : vscode.workspace.workspaceFolders?.[0]?.uri;

        const pickedFile = await kotUi.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            title: this.t('Choose DT file for "{0}"', scenarioName),
            openLabel: this.t('Use this DT file'),
            filters: {
                [this.t('1C DT files (*.dt)')]: ['dt']
            },
            defaultUri
        });
        if (!pickedFile || pickedFile.length === 0) {
            return undefined;
        }
        return pickedFile[0].fsPath;
    }

    private async promptVanessaConfigurationUpdate(
        scenarioName: string,
        workspaceRootPath: string,
        targetInfobasePath: string
    ): Promise<VanessaInfobasePreparationPlan['updateConfiguration'] | null | undefined> {
        const configuredSourceDirectory = this.resolveConfiguredFormExplorerConfigurationSourceDirectory(workspaceRootPath);
        const selection = await kotUi.showQuickPick(
            [
                {
                    label: this.t('No configuration update'),
                    description: targetInfobasePath,
                    detail: this.t('Use the current infobase configuration without updates.'),
                    actionKey: 'skip' as const
                },
                {
                    label: this.t('Update from configured source directory'),
                    description: configuredSourceDirectory || this.t('Configuration source directory is not configured.'),
                    detail: this.t('Load configuration from the directory set in Form Explorer settings and update DB configuration.'),
                    actionKey: 'sourceDirectory' as const
                },
                {
                    label: this.t('Update from .cf file'),
                    description: targetInfobasePath,
                    detail: this.t('Choose a custom .cf file and load it before Vanessa launch.'),
                    actionKey: 'cfFile' as const
                }
            ],
            {
                title: this.t('Update infobase configuration for "{0}"?', scenarioName),
                placeHolder: this.t('Choose whether and how to update configuration before launch.'),
                ignoreFocusOut: true
            }
        );
        if (!selection) {
            return undefined;
        }

        if (selection.actionKey === 'skip') {
            return null;
        }

        if (selection.actionKey === 'sourceDirectory') {
            if (!configuredSourceDirectory) {
                const openSettings = this.t('Open Settings');
                void kotUi.showErrorMessage(
                    this.t('Form Explorer configuration source directory is not configured or not found. Set kotTestToolkit.formExplorer.configurationSourceDirectory.'),
                    openSettings
                ).then(chosen => {
                    if (chosen === openSettings) {
                        void vscode.commands.executeCommand('workbench.action.openSettings', 'kotTestToolkit.formExplorer.configurationSourceDirectory');
                    }
                });
                return undefined;
            }

            return {
                kind: 'sourceDirectory',
                sourcePath: configuredSourceDirectory
            };
        }

        const pickedFile = await kotUi.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            title: this.t('Choose CF file for "{0}"', scenarioName),
            openLabel: this.t('Use this CF file'),
            filters: {
                [this.t('1C configuration files (*.cf)')]: ['cf']
            },
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri
        });
        if (!pickedFile || pickedFile.length === 0) {
            return undefined;
        }

        return {
            kind: 'cfFile',
            sourcePath: pickedFile[0].fsPath
        };
    }

    private async promptVanessaInfobasePreparationPlan(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        workspaceRootPath: string,
        jsonDefaultInfobasePath: string,
        builtDatabaseId?: string,
        managed = false
    ): Promise<VanessaInfobasePreparationPlan | null> {
        const lastSelectedInfobasePath = (await this.getScenarioCustomInfobasePath(scenarioKey))?.trim() || '';
        const quickPickItems: Array<vscode.QuickPickItem & {
            source: VanessaInfobasePreparationPlan['source'];
            infobasePath?: string;
        }> = [];
        const canReuseInfobaseReference = (infobaseReference: string): boolean => {
            if (!infobaseReference.trim()) {
                return false;
            }

            if (isServerInfobaseConnection(infobaseReference)) {
                return true;
            }

            const fileInfobasePath = getFileInfobasePath(infobaseReference) || infobaseReference;
            if (!isHostAccessibleFileInfobasePath(fileInfobasePath)) {
                return true;
            }

            return fs.existsSync(fileInfobasePath);
        };

        if (jsonDefaultInfobasePath
            && canReuseInfobaseReference(jsonDefaultInfobasePath)) {
            quickPickItems.push({
                label: this.t('Use path from JSON launch settings'),
                description: describeInfobaseConnection(jsonDefaultInfobasePath),
                detail: this.t('Reuse the infobase path already stored in the generated Vanessa JSON.'),
                source: 'json',
                infobasePath: normalizeInfobaseReference(jsonDefaultInfobasePath)
            });
        }

        const hasDistinctLastSelectedInfobase = lastSelectedInfobasePath
            && canReuseInfobaseReference(lastSelectedInfobasePath)
            && (!jsonDefaultInfobasePath
                || normalizeInfobaseConnectionIdentity(lastSelectedInfobasePath) !== normalizeInfobaseConnectionIdentity(jsonDefaultInfobasePath));
        if (hasDistinctLastSelectedInfobase) {
            quickPickItems.push({
                label: this.t('Use last selected infobase'),
                description: describeInfobaseConnection(lastSelectedInfobasePath),
                detail: this.t('Reuse the infobase selected earlier for this scenario.'),
                source: 'lastSelected',
                infobasePath: normalizeInfobaseReference(lastSelectedInfobasePath)
            });
        }

        quickPickItems.push(
            {
                label: this.t('Choose existing infobase'),
                detail: this.t('Select a KOT infobase or enter a file infobase path manually.'),
                source: 'existing'
            },
            {
                label: this.t('Create new infobase'),
                detail: this.t('Create a new file infobase and optionally restore/update it before launch.'),
                source: 'create'
            }
        );

        const selection = await kotUi.showQuickPick(quickPickItems, {
            title: managed ? this.t('Prepare infobase for "{0}" in Vanessa MCP', scenarioName)
                : this.t('Choose target infobase for Vanessa run of "{0}"', scenarioName),
            placeHolder: this.t('Select an existing infobase or create a new one for this launch.'),
            ignoreFocusOut: true
        });
        if (!selection) {
            return null;
        }

        let targetInfobasePath = selection.infobasePath?.trim() || '';
        let launcherRegistrationName: string | undefined;
        if (selection.source === 'existing') {
            const { pickManagedInfobasePath } = await loadInfobaseManager();
            const pickedPath = await pickManagedInfobasePath(this._context, this.t.bind(this), {
                allowBuildOnly: false,
                allowCreateNew: false,
                allowedKinds: ['file', 'server'],
                placeHolder: this.t('Choose target infobase for Vanessa run of "{0}"', scenarioName)
            });
            if (pickedPath === undefined || pickedPath === null || !pickedPath.trim()) {
                return null;
            }
            targetInfobasePath = normalizeInfobaseReference(pickedPath.trim());
        } else if (selection.source === 'create') {
            const createdInfobase = await this.promptNewVanessaInfobasePath(scenarioName, workspaceRootPath);
            if (!createdInfobase) {
                return null;
            }
            targetInfobasePath = createdInfobase.targetInfobasePath;
            launcherRegistrationName = createdInfobase.launcherRegistrationName;
        }

        if (!targetInfobasePath) {
            return null;
        }

        const targetFileInfobasePath = getFileInfobasePath(targetInfobasePath);
        const hostCanAccessTargetFileInfobase = !!(targetFileInfobasePath && isHostAccessibleFileInfobasePath(targetFileInfobasePath));
        if (selection.source !== 'create' && targetFileInfobasePath && hostCanAccessTargetFileInfobase && !fs.existsSync(targetFileInfobasePath)) {
            kotUi.showErrorMessage(
                this.t('Target infobase path does not exist: {0}', targetInfobasePath)
            );
            return null;
        }

        let recreateExistingInfobase = false;
        if (selection.source !== 'create' && targetFileInfobasePath) {
            const recreateSelection = await this.promptResetExistingVanessaInfobase(scenarioName, targetInfobasePath);
            if (recreateSelection === undefined) {
                return null;
            }
            recreateExistingInfobase = recreateSelection;
            if (recreateExistingInfobase && launcherEnabled()) {
                const { resolveLauncherInfobaseNameByPath } = await loadInfobasePicker();
                const existingLauncherName = await resolveLauncherInfobaseNameByPath(targetInfobasePath);
                if (existingLauncherName) {
                    launcherRegistrationName = existingLauncherName;
                } else {
                    const promptedLauncherName = await this.promptNewVanessaInfobaseLauncherName(scenarioName, targetInfobasePath);
                    if (!promptedLauncherName) {
                        return null;
                    }
                    launcherRegistrationName = promptedLauncherName;
                }
            }
        }

        let restoreDtPath: string | null | undefined = null;
        const shouldPromptRestoreDt = selection.source === 'create' || recreateExistingInfobase;
        if (shouldPromptRestoreDt) {
            const preferred = await this.resolvePreferredRestoreDtPathForScenario(scenarioKey, workspaceRootPath, builtDatabaseId);
            restoreDtPath = await this.promptVanessaRestoreDtPath(scenarioName, targetInfobasePath, preferred);
            if (restoreDtPath === undefined) {
                return null;
            }
        }
        const updateConfiguration = await this.promptVanessaConfigurationUpdate(
            scenarioName,
            workspaceRootPath,
            targetInfobasePath
        );
        if (updateConfiguration === undefined) {
            return null;
        }

        if ((selection.source === 'create' || recreateExistingInfobase) && !restoreDtPath && !updateConfiguration) {
            kotUi.showErrorMessage(
                selection.source === 'create'
                    ? this.t('New infobase would be empty. Choose DT restore or configuration update before launch.')
                    : this.t('Recreated infobase would be empty. Choose DT restore or configuration update before launch.')
            );
            return null;
        }

        return {
            targetInfobasePath,
            source: selection.source,
            createNewInfobase: selection.source === 'create',
            recreateExistingInfobase: recreateExistingInfobase || undefined,
            launcherRegistrationName,
            restoreDtPath: restoreDtPath || undefined,
            updateConfiguration: updateConfiguration || undefined
        };
    }

    private async confirmVanessaInfobasePreparation(plan: VanessaInfobasePreparationPlan, workspace: string, startup: string): Promise<boolean> {
        const target = getFileInfobasePath(plan.targetInfobasePath);
        const sources = [plan.restoreDtPath, plan.updateConfiguration?.sourcePath].filter((value): value is string => !!value);
        for (const source of sources) {
            const stat = await fs.promises.stat(source).catch(() => undefined);
            const directory = source === plan.updateConfiguration?.sourcePath && plan.updateConfiguration.kind === 'sourceDirectory';
            if (!(directory ? stat?.isDirectory() : stat?.isFile())) {
                throw new Error(this.t('Infobase preparation source not found: {0}', source));
            }
        }
        if (!plan.recreateExistingInfobase) { return true; }
        if (!target || !path.isAbsolute(target) || path.resolve(target) === path.parse(path.resolve(target)).root ||
            !(await fs.promises.lstat(target)).isDirectory() ||
            !await fs.promises.lstat(path.join(target, '1Cv8.1CD')).then(stat => stat.isFile(), () => false)) {
            throw new Error(this.t('Select an existing file infobase folder containing 1Cv8.1CD.'));
        }
        const directory = await fs.promises.realpath(target);
        for (const item of [workspace, startup, ...sources]) {
            if (this.isPathInside(directory, item) || this.isPathInside(directory, await fs.promises.realpath(item))) {
                throw new Error(this.t('The selected infobase folder contains the workspace, startup infobase or preparation files.'));
            }
        }
        const recreate = this.t('Recreate');
        return await kotUi.showWarningMessage(this.t('Recreate infobase "{0}" and delete all current files?', directory),
            { modal: true, detail: sources.join('\n') }, recreate) === recreate;
    }

    private async prepareTargetInfobaseForVanessa(
        plan: VanessaInfobasePreparationPlan,
        workspaceRootPath: string,
        outputChannel: vscode.OutputChannel,
        designerExePath: string
    ): Promise<void> {
        if (!plan.createNewInfobase && !plan.recreateExistingInfobase && !plan.restoreDtPath && !plan.updateConfiguration) {
            return;
        }

        const { updateManagedInfobaseMetadata } = await loadInfobaseManager();
        const runtimeDirectory = this.resolveVanessaRuntimeDirectory(workspaceRootPath);
        const logsDirectory = path.join(runtimeDirectory, 'infobase-setup-logs');
        const targetFileInfobasePath = getFileInfobasePath(plan.targetInfobasePath);
        const hostCanAccessTargetFileInfobase = !!(targetFileInfobasePath && isHostAccessibleFileInfobasePath(targetFileInfobasePath));
        await fs.promises.mkdir(logsDirectory, { recursive: true });
        if (targetFileInfobasePath && hostCanAccessTargetFileInfobase) {
            await fs.promises.mkdir(path.dirname(targetFileInfobasePath), { recursive: true });
        }

        const safeBaseName = describeInfobaseConnection(plan.targetInfobasePath).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'infobase';
        const makeLogPath = (stepName: string) => path.join(
            logsDirectory,
            `${Date.now()}-${safeBaseName}-${stepName}.log`
        );

        const designerBaseArgs = [
            'DESIGNER',
            '/DisableStartupDialogs',
            '/DisableStartupMessages',
            '/IBConnectionString',
            buildInfobaseConnectionArgument(plan.targetInfobasePath, { commandLine: true })
        ];

        const plannedSteps: Array<{ title: string; run: () => Promise<void> }> = [];

        if (plan.recreateExistingInfobase) {
            plannedSteps.push({
                title: this.t('Delete existing target infobase files'),
                run: async () => {
                    if (!targetFileInfobasePath) {
                        throw new Error(this.t('Recreate is available only for file-based target infobases.'));
                    }
                    if (!hostCanAccessTargetFileInfobase) {
                        throw new Error(this.t('Recreate is not supported for Windows file infobase paths when the extension runs outside Windows.'));
                    }

                    await this.clearInfobaseDirectoryContents(targetFileInfobasePath);
                }
            });
        }

        if (plan.createNewInfobase || plan.recreateExistingInfobase) {
            plannedSteps.push({
                title: this.t('Create target infobase'),
                run: async () => {
                    if (!targetFileInfobasePath) {
                        throw new Error(this.t('Create target infobase is available only for file-based infobases.'));
                    }

                    if (hostCanAccessTargetFileInfobase) {
                        await fs.promises.mkdir(targetFileInfobasePath, { recursive: true });
                    }
                    await this.runVanessaDesignerCommand(
                        designerExePath,
                        ['CREATEINFOBASE', buildFileInfobaseConnectionArgument(targetFileInfobasePath, { trailingSemicolon: true, commandLine: true })],
                        workspaceRootPath,
                        this.t('Create target infobase'),
                        makeLogPath('01-create-infobase'),
                        outputChannel
                    );
                    if (plan.createNewInfobase) {
                        const { rememberManualInfobase } = await loadInfobaseManager();
                        await rememberManualInfobase(this._context, plan.targetInfobasePath, plan.launcherRegistrationName);
                    }
                    if (plan.launcherRegistrationName && (plan.createNewInfobase
                        ? await registrationConsent(this.t.bind(this), plan.launcherRegistrationName)
                        : plan.recreateExistingInfobase && launcherEnabled())) {
                        await this.tryRegisterVanessaInfobaseInLauncher(
                            plan.targetInfobasePath,
                            plan.launcherRegistrationName,
                            outputChannel
                        );
                    }
                    await updateManagedInfobaseMetadata(this._context, plan.targetInfobasePath, {
                        displayName: plan.launcherRegistrationName || describeInfobaseConnection(plan.targetInfobasePath),
                        addRoles: ['vanessa'],
                        stateHint: 'empty'
                    });
                }
            });
        }

        if (plan.restoreDtPath) {
            plannedSteps.push({
                title: this.t('Restore target infobase from DT'),
                run: async () => {
                    await this.runVanessaDesignerCommandWithAuthRetry(
                        designerExePath,
                        plan.targetInfobasePath,
                        [
                            ...designerBaseArgs,
                            '/RestoreIB',
                            plan.restoreDtPath!
                        ],
                        workspaceRootPath,
                        this.t('Restore target infobase from DT'),
                        makeLogPath('02-restore-dt'),
                        outputChannel
                    );
                    await updateManagedInfobaseMetadata(this._context, plan.targetInfobasePath, {
                        displayName: plan.launcherRegistrationName || describeInfobaseConnection(plan.targetInfobasePath),
                        addRoles: ['vanessa'],
                        stateHint: 'ready'
                    });
                }
            });
        }

        if (plan.updateConfiguration?.kind === 'sourceDirectory') {
            plannedSteps.push({
                title: this.t('Update target infobase configuration from source directory'),
                run: async () => {
                    await this.runVanessaDesignerCommandWithAuthRetry(
                        designerExePath,
                        plan.targetInfobasePath,
                        [
                            ...designerBaseArgs,
                            '/LoadConfigFromFiles',
                            plan.updateConfiguration!.sourcePath,
                            '/UpdateDBCfg'
                        ],
                        workspaceRootPath,
                        this.t('Update target infobase configuration from source directory'),
                        makeLogPath('03-update-from-source'),
                        outputChannel
                    );
                    await updateManagedInfobaseMetadata(this._context, plan.targetInfobasePath, {
                        displayName: plan.launcherRegistrationName || describeInfobaseConnection(plan.targetInfobasePath),
                        addRoles: ['vanessa'],
                        stateHint: 'ready'
                    });
                }
            });
        }

        if (plan.updateConfiguration?.kind === 'cfFile') {
            plannedSteps.push({
                title: this.t('Update target infobase configuration from CF'),
                run: async () => {
                    await this.runVanessaDesignerCommandWithAuthRetry(
                        designerExePath,
                        plan.targetInfobasePath,
                        [
                            ...designerBaseArgs,
                            '/LoadCfg',
                            plan.updateConfiguration!.sourcePath,
                            '/UpdateDBCfg'
                        ],
                        workspaceRootPath,
                        this.t('Update target infobase configuration from CF'),
                        makeLogPath('03-update-from-cf'),
                        outputChannel
                    );
                    await updateManagedInfobaseMetadata(this._context, plan.targetInfobasePath, {
                        displayName: plan.launcherRegistrationName || describeInfobaseConnection(plan.targetInfobasePath),
                        addRoles: ['vanessa'],
                        stateHint: 'ready'
                    });
                }
            });
        }

        await kotUi.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: this.t('Preparing target infobase for Vanessa...'),
                cancellable: false
            },
            async progress => {
                const stepIncrement = plannedSteps.length > 0
                    ? 100 / plannedSteps.length
                    : 100;

                for (let index = 0; index < plannedSteps.length; index++) {
                    const step = plannedSteps[index];
                    progress.report({
                        increment: 0,
                        message: this.t(
                            'Step {0}/{1}: {2}',
                            String(index + 1),
                            String(plannedSteps.length),
                            step.title
                        )
                    });
                    await step.run();
                    progress.report({ increment: stepIncrement });
                }

                progress.report({
                    increment: 0,
                    message: this.t('Completed target infobase preparation.')
                });
            }
        );
    }

    private async clearInfobaseDirectoryContents(targetDirectoryPath: string): Promise<void> {
        const directoryEntries = await fs.promises.readdir(targetDirectoryPath, { withFileTypes: true });
        for (const entry of directoryEntries) {
            const entryPath = path.join(targetDirectoryPath, entry.name);
            await fs.promises.rm(entryPath, { recursive: true, force: true });
        }
    }

    private async tryRegisterVanessaInfobaseInLauncher(
        infobasePath: string,
        launcherRegistrationName: string,
        outputChannel: vscode.OutputChannel
    ): Promise<void> {
        try {
            const { registerInfobaseInLauncher } = await loadInfobasePicker();
            const registrationResult = await registerInfobaseInLauncher(infobasePath, launcherRegistrationName, 'confirmed');
            if (registrationResult.status === 'added') {
                this.outputInfo(
                    outputChannel,
                    this.t(
                        'Added target infobase to 1C launcher as "{0}" in {1}.',
                        registrationResult.registeredName || launcherRegistrationName,
                        registrationResult.sourceFilePath || this.t('<unknown file>')
                    )
                );
                return;
            }

            if (registrationResult.status === 'alreadyExists') {
                this.outputAdvanced(
                    outputChannel,
                    this.t(
                        'Target infobase is already registered in 1C launcher as "{0}".',
                        registrationResult.registeredName || launcherRegistrationName
                    )
                );
                return;
            }

            if (registrationResult.status === 'unsupported') {
                this.outputAdvanced(
                    outputChannel,
                    this.t('Target infobase launcher registration is not supported in the current extension host environment.')
                );
            }
        } catch (error: any) {
            this.outputError(
                outputChannel,
                this.t('Failed to add target infobase to 1C launcher: {0}', error?.message || String(error)),
                error
            );
        }
    }

    private launchInfobaseCandidates(json: JsonValue): VanessaInfobaseCandidate[] {
        const keys = new Set([
            ...getVanessaParameterAliases('PathToInfobase'), 'LaunchDBFolder', 'TestClientDBPath', 'InfobasePath', 'TestClientDB'
        ].map(key => key.toLowerCase()));
        // Business variables may also contain File=... strings. Never retarget those.
        return this.collectVanessaInfobaseCandidates(json).filter(candidate => this.isVanessaLaunchPointer(candidate.pointer)
            && keys.has(String(candidate.pointer.at(-1)).toLowerCase()));
    }

    private async planConnectedInfobase(artifact: ScenarioBuildArtifact, workspace: string, parameters: string,
        current: () => boolean): Promise<VanessaRunInfobase | undefined> {
        const json = JSON.parse(parameters);
        const plan = await this.promptVanessaInfobasePreparationPlan(artifact.scenarioKey, artifact.scenarioName, workspace,
            this.launchInfobaseCandidates(json)[0]?.extractedPath ?? '', typeof json?.БазаID === 'string' ? json.БазаID : undefined, true);
        if (!plan || !current()) { return; }
        const changesDatabase = !!(plan.createNewInfobase || plan.recreateExistingInfobase || plan.restoreDtPath || plan.updateConfiguration);
        let designer: string | undefined;
        let startup: string | undefined;
        if (changesDatabase) {
            const platform = await (await loadSharedStartupPlatform()).resolveSharedStartupPlatform(this.t.bind(this));
            if (!platform || !current()) { return; }
            designer = (await loadOneCPlatform()).resolveOneCDesignerExePath(platform.clientExePath) || undefined;
            if (!designer || !fs.existsSync(designer)) {
                throw new Error(this.t('1C Designer executable was not found next to client path: {0}', platform.clientExePath));
            }
            startup = (await loadStartupInfobase()).getSharedStartupInfobasePaths()?.infobaseDirectory;
            if (!startup) { throw new Error(this.t('Project folder must be opened.')); }
        }
        return {
            target: plan.targetInfobasePath, changesDatabase,
            confirm: async () => current() && (!changesDatabase || await this.confirmVanessaInfobasePreparation(plan, workspace, startup!)),
            prepare: async () => {
                if (!current()) { throw new Error(this.t('The test artifact changed. Run the test again.')); }
                if (designer) { await this.prepareTargetInfobaseForVanessa(plan, workspace, this.getRunOutputChannel(), designer); }
                await this.saveScenarioCustomInfobasePath(artifact.scenarioKey, plan.targetInfobasePath);
            }
        };
    }

    private async prepareVanessaLaunchContext(
        scenarioKey: ScenarioRuntimeKey,
        scenarioName: string,
        jsonLaunchPath: string,
        startupInfobasePath: string,
        workspaceRootPath: string,
        designerExePath: string,
        managed = false,
        isCurrent?: () => boolean,
        preparedTarget?: string
    ): Promise<VanessaLaunchContext | null> {
        let rawJson = '';
        let parsedJson: any = null;
        try {
            rawJson = fs.readFileSync(jsonLaunchPath, 'utf8').replace(/^\uFEFF/u, '');
            parsedJson = JSON.parse(rawJson);
        } catch {
            kotUi.showErrorMessage(
                this.t('Could not parse Vanessa launch JSON for "{0}".', scenarioName)
            );
            return null;
        }

        const candidates = this.launchInfobaseCandidates(parsedJson);
        if (candidates.length === 0 && !this._standaloneFeatureArtifacts?.has(scenarioKey)) {
            kotUi.showErrorMessage(
                this.t('Vanessa launch JSON for "{0}" does not contain launch infobase settings. Fill LaunchDBFolder, TestClientDBPath, InfobasePath or TestClientDB in the build parameters and rebuild tests.', scenarioName)
            );
            return null;
        }

        const jsonDefaultInfobase = candidates.length > 0
            ? candidates[0].extractedPath
            : '';
        const plan: VanessaInfobasePreparationPlan | null = preparedTarget ? {
            targetInfobasePath: preparedTarget, source: 'existing', createNewInfobase: false
        } : await this.promptVanessaInfobasePreparationPlan(
            scenarioKey,
            scenarioName,
            workspaceRootPath,
            jsonDefaultInfobase,
            typeof parsedJson?.БазаID === 'string' ? parsedJson.БазаID : undefined,
            managed
        );
        if (!plan) {
            return null;
        }
        const checkCurrent = () => {
            if (isCurrent && !isCurrent()) { throw new Error(this.t('The test artifact changed. Run the test again.')); }
        };
        checkCurrent();

        const chosenScenarioInfobasePath = plan.targetInfobasePath;
        const shouldPatchInfobase = !!preparedTarget || !jsonDefaultInfobase
            || chosenScenarioInfobasePath !== jsonDefaultInfobase;
        const needsTargetInfobasePreparation = Boolean(
            plan.createNewInfobase
            || plan.recreateExistingInfobase
            || plan.restoreDtPath
            || plan.updateConfiguration
        );

        if (!shouldPatchInfobase && !needsTargetInfobasePreparation) {
            await this.saveScenarioCustomInfobasePath(scenarioKey, chosenScenarioInfobasePath);
            return {
                startupInfobasePath,
                scenarioInfobasePath: chosenScenarioInfobasePath,
                vaParamsJsonPath: jsonLaunchPath,
                jsonWasPatched: false
            };
        }

        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
            kotUi.showWarningMessage(
                this.t('Could not apply selected infobase because Vanessa launch JSON could not be parsed.')
            );
            return null;
        }

        if (needsTargetInfobasePreparation) {
            if (!await this.confirmVanessaInfobasePreparation(plan, workspaceRootPath, startupInfobasePath)) { return null; }
            checkCurrent();
            await this.prepareTargetInfobaseForVanessa(plan, workspaceRootPath, this.getRunOutputChannel(), designerExePath);
        }
        checkCurrent();
        await this.saveScenarioCustomInfobasePath(scenarioKey, chosenScenarioInfobasePath);

        if (!shouldPatchInfobase) {
            return {
                startupInfobasePath,
                scenarioInfobasePath: chosenScenarioInfobasePath,
                vaParamsJsonPath: jsonLaunchPath,
                jsonWasPatched: false
            };
        }

        let patchedJson = JSON.parse(rawJson) as JsonValue;
        let infobaseChanged = false;
        if (candidates.length === 0 && this._standaloneFeatureArtifacts?.has(scenarioKey)) {
            patchedJson = ensureStandaloneFeatureTestClientInfobase(patchedJson, chosenScenarioInfobasePath);
            infobaseChanged = true;
        }
        if (shouldPatchInfobase) {
            for (const candidate of candidates) {
                const currentValue = getJsonValueAtPointer(patchedJson, candidate.pointer);
                if (typeof currentValue !== 'string') {
                    continue;
                }

                const nextValue = candidate.isConnectionString
                    ? this.patchConnectionStringFilePath(currentValue, chosenScenarioInfobasePath)
                    : chosenScenarioInfobasePath;
                if (nextValue !== currentValue) {
                    patchedJson = setJsonValueAtPointer(patchedJson, candidate.pointer, nextValue);
                    infobaseChanged = true;
                }
            }
        }

        if (!infobaseChanged) {
            return {
                startupInfobasePath,
                scenarioInfobasePath: chosenScenarioInfobasePath,
                vaParamsJsonPath: jsonLaunchPath,
                jsonWasPatched: false
            };
        }

        const tempDir = path.join(os.tmpdir(), 'kot-test-toolkit', 'vanessa');
        await fs.promises.mkdir(tempDir, { recursive: true });
        const safeScenarioName = scenarioName.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 64) || 'scenario';
        const tempJsonPath = path.join(tempDir, `${safeScenarioName}_${Date.now()}.json`);
        await fs.promises.writeFile(tempJsonPath, JSON.stringify(patchedJson, null, 2), 'utf8');
        if (this._standaloneFeatureArtifacts?.has(scenarioKey)) {
            this._standaloneFeatureRuntimeJsonPaths.add(path.resolve(tempJsonPath));
        }

        return {
            startupInfobasePath,
            scenarioInfobasePath: chosenScenarioInfobasePath,
            vaParamsJsonPath: tempJsonPath,
            jsonWasPatched: true
        };
    }

    private async createVanessaDebugLaunchContext(
        jsonLaunchPath: string,
        startupInfobasePath: string,
        workspaceRootPath: string,
        selected: VanessaDebugClientSelection,
        standaloneFeaturePath?: string
    ): Promise<VanessaLaunchContext | null> {
        let scenarioInfobasePath = startupInfobasePath;
        let parsedJson: JsonValue;
        try {
            parsedJson = JSON.parse((await fs.promises.readFile(jsonLaunchPath, 'utf8')).replace(/^\uFEFF/u, '')) as JsonValue;
            if (standaloneFeaturePath) { parsedJson = targetStandaloneFeatureLaunchJson(parsedJson, standaloneFeaturePath); }
            scenarioInfobasePath = this.collectVanessaInfobaseCandidates(parsedJson)[0]?.extractedPath
                || startupInfobasePath;
        } catch {
            kotUi.showErrorMessage(this.t('Could not parse Vanessa launch JSON for safe manual debug.'));
            return null;
        }

        if (selected.mode === 'clients') {
            scenarioInfobasePath = normalizeInfobaseReference(selected.clients[0].infobase);
        }
        const runtimePath = await this.writeVanessaManualDebugJson(parsedJson, selected, path.basename(jsonLaunchPath, '.json'), workspaceRootPath);

        return {
            startupInfobasePath,
            scenarioInfobasePath,
            vaParamsJsonPath: runtimePath,
            jsonWasPatched: true
        };
    }

    private async runScenarioInVanessaBuiltIn(
        scenarioName: string,
        targetKind: 'feature' | 'json',
        targetPath: string,
        artifact: ScenarioBuildArtifact,
        options?: {
            manualDebug?: boolean;
            mcpPort?: number;
            isCurrent?: () => boolean;
            preparedTarget?: string;
        }
    ): Promise<'started' | 'skipped' | 'aborted'> {
        const manualDebug = !!options?.manualDebug;
        const managed = options?.mcpPort !== undefined;
        const keepOpen = manualDebug || managed;
        const workspaceFolder = (artifact.sourceUri && vscode.workspace.getWorkspaceFolder(artifact.sourceUri)) ?? vscode.workspace.workspaceFolders?.[0];
        if (!workspaceFolder) {
            kotUi.showErrorMessage(this.t('Project folder must be opened.'));
            return 'skipped';
        }

        const workspaceRootPath = workspaceFolder.uri.fsPath;
        const debugClients = manualDebug ? await this.resolveVanessaDebugClientsForLaunch() : undefined;
        if (manualDebug && !debugClients) { return 'aborted'; }
        const jsonLaunchPath = artifact.combinedJsonPath || artifact.jsonPath || (targetKind === 'json' ? targetPath : '');
        if (!jsonLaunchPath) {
            kotUi.showWarningMessage(this.t('Built-in Vanessa launcher requires JSON artifact for "{0}". Switch launch mode to json or set command template.', scenarioName));
            return 'skipped';
        }
        if (!fs.existsSync(jsonLaunchPath)) {
            kotUi.showWarningMessage(this.t('JSON launch file not found at path: {0}', jsonLaunchPath));
            return 'skipped';
        }
        let launchFolder: string | undefined;
        let addedLibraries: readonly string[] = [];
        if (!manualDebug) {
            const { launchLibraryCatalogs, launchVanessaFolder } = await import('./standaloneFeatureLaunch.js');
            const initialJson = await fs.promises.readFile(jsonLaunchPath, 'utf8');
            let launchSettings: JsonValue;
            try { launchSettings = JSON.parse(initialJson.replace(/^\uFEFF/u, '')) as JsonValue; }
            catch {
                kotUi.showErrorMessage(this.t('Could not parse Vanessa launch JSON for "{0}".', scenarioName));
                return 'aborted';
            }
            launchFolder = launchVanessaFolder(launchSettings);
            if (this.checkProjectLibraries && artifact.featurePath) {
                const { resolveVanessaLibraryCatalogs } = await import('./projectLibraryRoots.js');
                const uri = vscode.Uri.file(artifact.featurePath).toString();
                const text = await fs.promises.readFile(artifact.featurePath, 'utf8');
                const catalogs = launchLibraryCatalogs(launchSettings);
                const roots = catalogs ? resolveVanessaLibraryCatalogs(catalogs.owner[catalogs.key], workspaceRootPath) : undefined;
                if (!await this.checkProjectLibraries([{ uri, text }], roots, catalogs ? async folders => {
                    addedLibraries = folders;
                    return true;
                } : undefined)) { return 'aborted'; }
                if (await fs.promises.readFile(jsonLaunchPath, 'utf8') !== initialJson || await fs.promises.readFile(artifact.featurePath, 'utf8') !== text) {
                    throw new Error(this.t('The test artifact changed. Run the test again.'));
                }
            }
        }
        const { resolveOneCDesignerExePath } = await loadOneCPlatform();
        const { resolveSharedStartupPlatform } = await loadSharedStartupPlatform();
        const selectedPlatform = await resolveSharedStartupPlatform(this.t.bind(this), { interactive: !hasKotInteraction?.() });
        if (!selectedPlatform) {
            return 'aborted';
        }

        const oneCPath = selectedPlatform.clientExePath;
        if (!fs.existsSync(oneCPath)) {
            kotUi.showErrorMessage(
                this.t('1C:Enterprise client file not found at path: {0}', oneCPath)
            );
            return 'skipped';
        }

        let oneCDesignerPath: string | undefined;
        if (!manualDebug) {
            oneCDesignerPath = resolveOneCDesignerExePath(oneCPath) || undefined;
            if (!oneCDesignerPath || !fs.existsSync(oneCDesignerPath)) {
                kotUi.showErrorMessage(
                    this.t('1C Designer executable was not found next to client path: {0}', oneCPath)
                );
                return 'skipped';
            }
        }

        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const { YamlParametersManager } = await import('./yamlParametersManager.js');
        let vanessaEpfSetting = await YamlParametersManager.getInstance(this._context).loadVanessaEpfPath(workspaceFolder.uri);
        if (launchFolder) {
            const epf = path.join(this.resolvePathFromWorkspaceSetting(launchFolder, workspaceRootPath), 'vanessa-automation.epf');
            if (await fs.promises.stat(epf).then(stat => stat.isFile(), () => false) &&
                (!vanessaEpfSetting || path.relative(path.dirname(epf), path.dirname(this.resolvePathFromWorkspaceSetting(vanessaEpfSetting, workspaceRootPath))) !== '')) {
                vanessaEpfSetting = epf;
            }
        }
        if (!vanessaEpfSetting) {
            kotUi.showErrorMessage(
                this.t('Path to Vanessa Automation EPF is not specified in settings.'),
                this.t('Open Settings')
            ).then(selection => {
                if (selection === this.t('Open Settings')) {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'kotTestToolkit.runVanessa.vanessaEpfPath');
                }
            });
            return 'skipped';
        }
        const vanessaEpfPath = this.resolvePathFromWorkspaceSetting(vanessaEpfSetting, workspaceRootPath);
        if (!fs.existsSync(vanessaEpfPath)) {
            kotUi.showErrorMessage(
                this.t('Vanessa Automation EPF file not found at path: {0}', vanessaEpfPath),
                this.t('Open Settings')
            ).then(selection => {
                if (selection === this.t('Open Settings')) {
                    vscode.commands.executeCommand('workbench.action.openSettings', 'kotTestToolkit.runVanessa.vanessaEpfPath');
                }
            });
            return 'skipped';
        }

        if (managed) {
            // Inspect the distribution actually selected by this test, including its instrpath override.
            const changelog = getVanessaChangelogPath(vanessaEpfPath, path);
            const version = extractVanessaVersionFromChangelog(await fs.promises.readFile(changelog, 'utf8').catch(() => ''));
            if (version && compareVanessaVersions(version, '1.2.043.45') < 0) {
                const proceed = this.t('Try MCP anyway');
                const choice = await kotUi.showWarningMessage(this.t('Vanessa {0} predates the MCP versions tested with KOT.', version),
                    { modal: true, detail: this.t('Use Vanessa 1.2.043.45 or later, or select process mode in the test execution settings. No infobase has been changed.') }, proceed);
                if (choice !== proceed) { return 'aborted'; }
            }
        }
        const startupInfobase = await this.ensureSharedStartupInfobaseReady(
            oneCPath,
            this.t('Preparing shared startup infobase for Vanessa...')
        );
        if (!startupInfobase) { return 'skipped'; }
        if (managed) {
            const { ensureSharedStartupInfobaseMcpReady } = await loadStartupInfobase();
            await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: this.t('Preparing Vanessa MCP components…') },
                () => ensureSharedStartupInfobaseMcpReady(this._context, oneCPath, startupInfobase));
        }

        const launchContext = manualDebug
            ? await this.createVanessaDebugLaunchContext(
                jsonLaunchPath,
                startupInfobase.infobaseDirectory,
                workspaceRootPath,
                debugClients!,
                this._standaloneFeatureArtifacts?.has(artifact.scenarioKey) ? artifact.featurePath : undefined
            )
            : await this.prepareVanessaLaunchContext(
                artifact.scenarioKey,
                scenarioName,
                jsonLaunchPath,
                startupInfobase.infobaseDirectory,
                workspaceRootPath,
                oneCDesignerPath!,
                managed,
                options?.isCurrent,
                options?.preparedTarget
            );
        if (!launchContext) {
            return 'aborted';
        }

        const startupInfobasePathForRun = launchContext.startupInfobasePath;
        const scenarioInfobasePath = launchContext.scenarioInfobasePath;
        let launchJsonPath = launchContext.vaParamsJsonPath;
        const librariesPatched = addedLibraries.length > 0;
        if (managed || librariesPatched) {
            const prepared = launchJsonPath;
            try {
                const runtime = JSON.parse((await fs.promises.readFile(prepared, 'utf8')).replace(/^\uFEFF/u, '')) as JsonValue;
                if (librariesPatched) {
                    const { launchLibraryCatalogs } = await import('./standaloneFeatureLaunch.js');
                    const { appendVanessaLibraryCatalogs } = await import('./projectLibraryRoots.js');
                    const catalogs = launchLibraryCatalogs(runtime);
                    if (catalogs) { catalogs.owner[catalogs.key] = appendVanessaLibraryCatalogs(catalogs.owner[catalogs.key], addedLibraries); }
                }
                if (managed) {
                    launchJsonPath = await this.writeVanessaManualDebugJson(runtime, { mode: 'scenario', clients: [] }, scenarioName, workspaceRootPath, options!.mcpPort);
                } else {
                    const runtimeRoot = this.resolveVanessaRuntimeDirectory(workspaceRootPath);
                    await fs.promises.mkdir(runtimeRoot, { recursive: true });
                    launchJsonPath = path.join(runtimeRoot, `kot-libraries-${randomUUID()}.json`);
                    await fs.promises.writeFile(launchJsonPath, JSON.stringify(runtime, null, 2), { encoding: 'utf8', flag: 'wx' });
                }
            } finally {
                if (launchContext.jsonWasPatched) { await fs.promises.unlink(prepared).catch(() => undefined); }
            }
        }

        const vaCommandParts = [
            'ShowMainForm',
            'QuietInstallVanessaExt',
            `VAParams=${launchJsonPath}`,
            'WithoutSendingStatistics'
        ];
        if (keepOpen) {
            vaCommandParts.push('UseEditor');
        } else {
            vaCommandParts.unshift('StartFeaturePlayer');
            // Force close behavior for automated runs, regardless of JSON language/aliases.
            vaCommandParts.push(
                'RunScenarios=true',
                'ExecuteScenarios=true',
                'QuitSystemOnComplete=true',
                'CloseSystemOnComplete=true',
                'CloseTestClientAfterScenarioRun=true',
                'CloseTestClient=true'
            );
        }
        const commandParts = managed ? managedVanessaCommandParts(vaCommandParts, options!.mcpPort!) : vaCommandParts;
        const vaCommand = `${commandParts.join(';')};`;
        const args = [
            ...this.buildStartupParams(startupInfobasePathForRun, startupInfobase.authentication),
            '/Execute',
            vanessaEpfPath,
            '/C',
            vaCommand,
            '/TESTMANAGER'
        ];

        const outputChannel = this.getRunOutputChannel();
        if (manualDebug && this.shouldShowVanessaOutputPanel()) {
            outputChannel.show(true);
        }
        const outputTitle = manualDebug
            ? this.t('Opening Vanessa Automation manual debug session for "{0}"...', scenarioName)
            : managed ? this.t('Starting Vanessa MCP for "{0}" on port {1}…', scenarioName, String(options!.mcpPort))
                : this.t('Starting Vanessa Automation launch for "{0}" via built-in runner...', scenarioName);
        this.outputInfo(outputChannel, outputTitle);
        this.outputAdvanced(outputChannel, this.t('Vanessa EPF path: {0}', vanessaEpfPath));
        this.outputAdvanced(outputChannel, this.t('Vanessa JSON run settings: {0}', launchJsonPath));
        this.outputAdvanced(outputChannel, this.t('Requested artifact mode: {0}', targetKind));
        this.outputAdvanced(outputChannel, this.t('Requested artifact path: {0}', targetPath));
        this.outputAdvanced(outputChannel, this.t('Using startup infobase path for this run: {0}', startupInfobasePathForRun));
        this.outputAdvanced(outputChannel, this.t('Using scenario infobase path for this run: {0}', scenarioInfobasePath));
        const resolvedRunLogPath = this.resolveVanessaLogPathFromJson(launchJsonPath, workspaceRootPath);
        if (!keepOpen) {
            this.cleanupVanessaRunLogFileBeforeRun(launchJsonPath, workspaceRootPath, outputChannel);
            this.cleanupVanessaStatusFileBeforeRun(launchJsonPath, workspaceRootPath, outputChannel);
            this.attachRunLogToRunningScenario(
                artifact.scenarioKey,
                scenarioName,
                resolvedRunLogPath
            );
        }

        let manualDebugStarted = false;
        try {
            await this.prepareVanessaInterfaceLanguage(oneCPath, startupInfobase);
            if (options?.isCurrent && !options.isCurrent()) { throw new Error(this.t('The test artifact changed. Run the test again.')); }
            if (keepOpen) {
                await this.execute1CProcessDetached(
                    oneCPath,
                    args,
                    workspaceRootPath,
                    `Vanessa Automation Manual (${scenarioName})`,
                    outputChannel,
                    () => { void this.releaseVanessaDebugRuntimeJson(launchJsonPath); }
                );
                manualDebugStarted = true;
                if (managed) { this.rememberManagedVanessaRunLog(options!.mcpPort!, launchJsonPath, workspaceRootPath); }
            } else {
                await this.execute1CProcess(
                    oneCPath,
                    args,
                    workspaceRootPath,
                    `Vanessa Automation (${scenarioName})`,
                    { outputChannel }
                );

                const statusResult = this.validateVanessaRunLogFromJson(launchJsonPath, workspaceRootPath, outputChannel);
                if (!statusResult.ok) {
                    throw new Error(statusResult.message);
                }
            }

            const { updateManagedInfobaseMetadata } = await loadInfobaseManager();
            await updateManagedInfobaseMetadata(this._context, scenarioInfobasePath, {
                displayName: path.basename(scenarioInfobasePath),
                addRoles: ['vanessa'],
                lastLaunchAt: new Date().toISOString(),
                lastLaunchKind: manualDebug ? 'vanessaManual' : 'vanessa',
                lastRunLogPath: resolvedRunLogPath || null,
                lastRunLogAt: resolvedRunLogPath ? new Date().toISOString() : null
            });
        } finally {
            if (keepOpen && !manualDebugStarted) { await this.releaseVanessaDebugRuntimeJson(launchJsonPath); }
            if ((launchContext.jsonWasPatched || librariesPatched) && !keepOpen) {
                try {
                    await fs.promises.unlink(launchJsonPath);
                } catch {
                    // Ignore cleanup errors for temporary launch json.
                }
            }
        }
        return 'started';
    }

    private async openScenarioInVanessaManual(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<void> {
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return;
        }

        if (this.isScenarioRunInProgress(scenarioName, scenarioKey)) {
            kotUi.showWarningMessage(this.t('Scenario "{0}" is already running.', scenarioName));
            return;
        }

        this.pruneScenarioBuildArtifactsByCache();
        const artifact = this.getScenarioBuildArtifact(scenarioName, scenarioKey);
        if (!artifact || (!artifact.featurePath && !artifact.jsonPath)) {
            kotUi.showWarningMessage(this.t('No build artifacts found for scenario "{0}". Build tests first.', scenarioName));
            return;
        }

        const lastLaunchContext = this._scenarioLastLaunchContexts.get(artifact.scenarioKey);
        const launchTarget = this.resolveScenarioLaunchTarget(
            scenarioName,
            artifact,
            lastLaunchContext?.targetKind,
            true
        );
        if (!launchTarget) {
            return;
        }

        if (this._staleBuiltScenarioNames.has(artifact.scenarioKey)) {
            const continueOpen = this.t('Open anyway');
            const selection = await kotUi.showWarningMessage(
                this.t('Artifacts for "{0}" may be outdated because related scenarios changed after build.', scenarioName),
                { modal: true },
                continueOpen
            );
            if (selection !== continueOpen) {
                return;
            }
        }

        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const commandTemplate = (config.get<string>('runVanessa.commandTemplate') || '').trim();
        if (commandTemplate) {
            kotUi.showInformationMessage(
                this.t('Manual debug open uses built-in Vanessa launcher and ignores runVanessa.commandTemplate.')
            );
        }
        this.getRunOutputChannel().clear();

        try {
            const launchStatus = await this.runScenarioInVanessaBuiltIn(
                scenarioName,
                launchTarget.targetKind,
                launchTarget.targetPath,
                artifact,
                { manualDebug: true }
            );
            if (launchStatus === 'started') {
                kotUi.showInformationMessage(
                    this.t('Vanessa manual debug session started for scenario "{0}".', scenarioName)
                );
                const outputChannel = this.getRunOutputChannel();
                this.outputInfo(outputChannel, this.t('Vanessa manual debug session started for scenario "{0}".', scenarioName));
            } else if (launchStatus === 'skipped') {
                await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(launchTarget.targetPath));
                kotUi.showInformationMessage(
                    this.t('Built-in launch was skipped. Opened {0} artifact for "{1}".', launchTarget.targetKind, scenarioName)
                );
            }
        } catch (error: any) {
            const errorMessage = error?.message || String(error);
            const outputChannel = this.getRunOutputChannel();
            this.outputError(
                outputChannel,
                this.t('Failed to open Vanessa manual debug session for "{0}": {1}', scenarioName, errorMessage),
                error
            );
            kotUi.showErrorMessage(
                this.t('Failed to open Vanessa manual debug session for "{0}": {1}', scenarioName, errorMessage)
            );
        }
    }

    private resolveFeatureTrackingSession(document: vscode.TextDocument): {
        sessionKey: string;
        displayName: string;
        featurePath: string;
        expectedScenarioName?: string;
    } | undefined {
        if (document.uri.scheme !== 'file') {
            return undefined;
        }
        if (path.extname(document.uri.fsPath).toLowerCase() !== '.feature') {
            return undefined;
        }

        this.pruneScenarioBuildArtifactsByCache();

        const currentFeatureKey = this.normalizeFilePathForComparison(document.uri.fsPath);
        if (!currentFeatureKey) {
            return undefined;
        }

        for (const artifact of this.getRuntimeArtifacts().values()) {
            const artifactFeaturePath = artifact.featurePath?.trim();
            if (!artifactFeaturePath) {
                continue;
            }
            const artifactFeatureKey = this.normalizeFilePathForComparison(artifactFeaturePath);
            if (!artifactFeatureKey) {
                continue;
            }
            if (artifactFeatureKey === currentFeatureKey) {
                return {
                    sessionKey: artifact.scenarioKey,
                    displayName: artifact.scenarioName,
                    featurePath: artifactFeaturePath,
                    expectedScenarioName: this._standaloneFeatureArtifacts?.has(artifact.scenarioKey) ? undefined : artifact.scenarioName
                };
            }
        }

        const baseName = path.basename(document.uri.fsPath, path.extname(document.uri.fsPath)) || path.basename(document.uri.fsPath);
        return {
            sessionKey: `feature::${currentFeatureKey}`,
            displayName: baseName,
            featurePath: document.uri.fsPath,
            expectedScenarioName: undefined
        };
    }

    private resolveFeatureTrackingSessionByFeaturePath(featurePathRaw: string): {
        sessionKey: string;
        displayName: string;
        featurePath: string;
        expectedScenarioName?: string;
    } | undefined {
        const featurePath = this.stripWrappingQuotes(featurePathRaw).trim();
        if (!featurePath) {
            return undefined;
        }

        this.pruneScenarioBuildArtifactsByCache();
        const featureKey = this.normalizeFilePathForComparison(featurePath);
        if (!featureKey) {
            return undefined;
        }

        for (const artifact of this.getRuntimeArtifacts().values()) {
            const artifactFeaturePath = artifact.featurePath?.trim();
            if (!artifactFeaturePath) {
                continue;
            }
            const artifactFeatureKey = this.normalizeFilePathForComparison(artifactFeaturePath);
            if (!artifactFeatureKey) {
                continue;
            }
            if (artifactFeatureKey === featureKey) {
                return {
                    sessionKey: artifact.scenarioKey,
                    displayName: artifact.scenarioName,
                    featurePath: artifactFeaturePath,
                    expectedScenarioName: this._standaloneFeatureArtifacts?.has(artifact.scenarioKey) ? undefined : artifact.scenarioName
                };
            }
        }

        const baseName = path.basename(featurePath, path.extname(featurePath)) || path.basename(featurePath);
        return {
            sessionKey: `feature::${featureKey}`,
            displayName: baseName,
            featurePath,
            expectedScenarioName: undefined
        };
    }

    private parseTrackingSessionFromLogFile(
        runLogPath: string, currentRun?: string
    ): {
        session: { sessionKey: string; displayName: string; featurePath: string; expectedScenarioName?: string };
        scenarioFromLog?: string;
        featurePathFromLog: string;
    } | undefined {
        if (!runLogPath || !fs.existsSync(runLogPath)) {
            return undefined;
        }

        let content = '';
        try {
            content = currentRun ?? fs.readFileSync(runLogPath, 'utf8');
        } catch {
            return undefined;
        }

        const lines = content.split(/\r\n|\r|\n/);
        let featurePathFromLog: string | undefined;
        let scenarioNameFromLog: string | undefined;
        for (const line of lines) {
            if (!featurePathFromLog) {
                featurePathFromLog = extractFeaturePathFromRunLogLine(line);
            }
            if (!scenarioNameFromLog) {
                scenarioNameFromLog = extractScenarioNameFromRunLogLine(line);
            }
            if (featurePathFromLog && scenarioNameFromLog) {
                break;
            }
        }

        if (!featurePathFromLog) {
            return undefined;
        }

        const session = this.resolveFeatureTrackingSessionByFeaturePath(featurePathFromLog);
        if (!session) {
            return undefined;
        }

        return {
            session,
            scenarioFromLog: scenarioNameFromLog?.trim() || undefined,
            featurePathFromLog
        };
    }

    public async trackScenarioRunByActiveFeatureEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== 'file' || path.extname(editor.document.uri.fsPath).toLowerCase() !== '.feature') {
            kotUi.showWarningMessage(this.t('Open a feature file to use this command.'));
            return;
        }

        const trackingSession = this.resolveFeatureTrackingSession(editor.document);
        if (!trackingSession) {
            return;
        }

        await this.trackScenarioRunByLog(
            trackingSession.sessionKey,
            {
                displayName: trackingSession.displayName,
                featurePath: trackingSession.featurePath,
                expectedScenarioName: trackingSession.expectedScenarioName
            }
        );
    }

    public async switchTrackedRunByActiveFeatureEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== 'file' || path.extname(editor.document.uri.fsPath).toLowerCase() !== '.feature') {
            kotUi.showWarningMessage(this.t('Open a feature file to use this command.'));
            return;
        }

        const trackingSession = this.resolveFeatureTrackingSession(editor.document);
        if (!trackingSession) {
            return;
        }

        await this.switchTrackedScenarioRun(
            trackingSession.sessionKey,
            {
                displayName: trackingSession.displayName,
                includeInternalRun: !!trackingSession.expectedScenarioName
            }
        );
    }

    public async stopTrackedRunByActiveFeatureEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== 'file' || path.extname(editor.document.uri.fsPath).toLowerCase() !== '.feature') {
            kotUi.showWarningMessage(this.t('Open a feature file to use this command.'));
            return;
        }

        const trackingSession = this.resolveFeatureTrackingSession(editor.document);
        if (!trackingSession) {
            return;
        }

        const trackedRuns = this.getTrackedRunsMapForScenario(trackingSession.sessionKey);
        if (!trackedRuns || trackedRuns.size === 0) {
            kotUi.showInformationMessage(
                this.t('No tracked runs are active for "{0}".', trackingSession.displayName)
            );
            return;
        }

        this.clearTrackedRunLogWatchersForScenario(trackingSession.sessionKey);
        this.sendRunArtifactsStateToWebview();
        kotUi.showInformationMessage(
            this.t('Stopped tracked runs for "{0}".', trackingSession.displayName)
        );
    }

    public async trackScenarioRunByActiveLogEditor(): Promise<void> {
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.uri.scheme !== 'file' || path.extname(editor.document.uri.fsPath).toLowerCase() !== '.log') {
            kotUi.showWarningMessage(this.t('Open a log file to use this command.'));
            return;
        }

        const runLogPath = editor.document.uri.fsPath;
        const parsed = this.parseTrackingSessionFromLogFile(runLogPath);
        if (!parsed) {
            kotUi.showWarningMessage(
                this.t('No Feature path found in log header. Use feature context menu command instead.')
            );
            return;
        }

        const started = await this.trackScenarioRunByLog(
            parsed.session.sessionKey,
            {
                displayName: parsed.session.displayName,
                featurePath: parsed.session.featurePath,
                // For unbound feature sessions do not lock to Scenario marker from log header,
                // because external logs may interleave nested scenario markers.
                expectedScenarioName: parsed.session.expectedScenarioName,
                preferredRunLogPath: runLogPath
            }
        );
        if (!started) {
            return;
        }

        await this.openFeatureFromTrackedLogSession(parsed.session, parsed.featurePathFromLog);
    }

    private resolveRunLogPathInput(rawInput: string): string {
        const normalizedInput = this.stripWrappingQuotes(rawInput).trim();
        if (!normalizedInput) {
            return '';
        }
        if (path.isAbsolute(normalizedInput)) {
            return path.normalize(normalizedInput);
        }
        const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        return path.resolve(workspaceRootPath, normalizedInput);
    }

    private getExpectedRunLogNameCandidates(options: {
        displayName?: string;
        expectedScenarioName?: string;
        featurePath?: string;
        sessionKey?: string;
    }): string[] {
        const candidates = new Set<string>();
        const expectedScenarioName = options.expectedScenarioName?.trim();
        if (expectedScenarioName) {
            candidates.add(expectedScenarioName);
        }

        const displayName = options.displayName?.trim();
        if (displayName) {
            candidates.add(displayName);
        }

        const artifactFeaturePath = options.expectedScenarioName
            ? this.getScenarioBuildArtifact(options.expectedScenarioName)?.featurePath
            : undefined;
        const featurePath = options.featurePath?.trim() || artifactFeaturePath?.trim() || '';
        const featureBaseName = featurePath
            ? path.basename(featurePath, path.extname(featurePath))
            : '';
        if (featureBaseName.trim()) {
            candidates.add(featureBaseName.trim());
        }

        return Array.from(candidates);
    }

    private doesRunLogNameMatchFeature(
        runLogPath: string,
        options: {
            displayName?: string;
            expectedScenarioName?: string;
            featurePath?: string;
            sessionKey?: string;
        }
    ): boolean {
        const runLogBaseName = path.basename(runLogPath, path.extname(runLogPath));
        const normalizedRunLogName = this.normalizeScenarioLookupKey(runLogBaseName);
        if (!normalizedRunLogName) {
            return false;
        }

        const expectedNames = this.getExpectedRunLogNameCandidates(options);
        for (const expectedName of expectedNames) {
            const normalizedExpected = this.normalizeScenarioLookupKey(expectedName);
            if (!normalizedExpected) {
                continue;
            }
            if (normalizedRunLogName === normalizedExpected
                || normalizedRunLogName.startsWith(normalizedExpected)
                || normalizedExpected.startsWith(normalizedRunLogName)) {
                return true;
            }
        }
        return false;
    }

    private async promptRunLogPathForTracking(displayName: string): Promise<string | undefined> {
        const chooseFileLabel = this.t('Choose log file');
        const manualPathLabel = this.t('Enter log path manually');
        const source = await kotUi.showQuickPick(
            [
                {
                    label: chooseFileLabel,
                    description: this.t('Select run log file from disk.'),
                    source: 'file'
                },
                {
                    label: manualPathLabel,
                    description: this.t('Specify run log path manually.'),
                    source: 'manual'
                }
            ] as Array<vscode.QuickPickItem & { source: 'file' | 'manual' }>,
            {
                title: this.t('Track scenario run by log for "{0}"', displayName),
                placeHolder: this.t('Choose how to provide run log path.'),
                ignoreFocusOut: true
            }
        );
        if (!source) {
            return undefined;
        }

        if (source.source === 'file') {
            const selected = await kotUi.showOpenDialog({
                canSelectFiles: true,
                canSelectFolders: false,
                canSelectMany: false,
                openLabel: this.t('Use this log file'),
                title: this.t('Select run log file for "{0}"', displayName),
                defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri
            });
            if (!selected || selected.length === 0) {
                return undefined;
            }
            return selected[0].fsPath;
        }

        const manualValue = await kotUi.showInputBox({
            title: this.t('Track scenario run by log for "{0}"', displayName),
            prompt: this.t('Enter absolute or workspace-relative path to run log file.'),
            placeHolder: this.t('Example: .vscode/kot-runtime/vanessa/myScenario.log'),
            ignoreFocusOut: true,
            validateInput: (value) => value.trim().length > 0
                ? undefined
                : this.t('Path cannot be empty.')
        });
        if (!manualValue) {
            return undefined;
        }
        return this.resolveRunLogPathInput(manualValue);
    }

    private getRunStatusLabel(status: 'idle' | 'running' | 'passed' | 'failed'): string {
        if (status === 'running') {
            return this.t('Run in progress');
        }
        if (status === 'failed') {
            return this.t('Last run failed');
        }
        if (status === 'passed') {
            return this.t('Last run passed');
        }
        return this.t('Ready to run');
    }

    private async trackScenarioRunByLog(
        sessionKey: string,
        options?: {
            displayName?: string;
            featurePath?: string;
            expectedScenarioName?: string;
            preferredRunLogPath?: string;
        }
    ): Promise<boolean> {
        this.pruneScenarioBuildArtifactsByCache();
        const displayName = options?.displayName?.trim() || sessionKey;
        const featurePath = options?.featurePath?.trim();
        const expectedScenarioName = options?.expectedScenarioName?.trim();
        const preferredRunLogPath = options?.preferredRunLogPath?.trim();
        const runLogPathRaw = preferredRunLogPath || await this.promptRunLogPathForTracking(displayName);
        if (!runLogPathRaw) {
            return false;
        }
        const runLogPath = this.resolveRunLogPathInput(runLogPathRaw);
        if (!runLogPath) {
            return false;
        }

        if (!fs.existsSync(runLogPath)) {
            kotUi.showWarningMessage(this.t('Run log file not found at path: {0}', runLogPath));
            return false;
        }

        let stat: fs.Stats;
        try {
            stat = fs.statSync(runLogPath);
        } catch {
            kotUi.showWarningMessage(this.t('Run log file not found at path: {0}', runLogPath));
            return false;
        }
        if (!stat.isFile()) {
            kotUi.showWarningMessage(this.t('Selected path is not a file: {0}', runLogPath));
            return false;
        }

        if (!this.doesRunLogNameMatchFeature(runLogPath, {
            displayName,
            expectedScenarioName,
            featurePath,
            sessionKey
        })) {
            const continueAction = this.t('Track anyway');
            const selection = await kotUi.showWarningMessage(
                this.t('Run log file name does not match feature name for scenario "{0}".', displayName),
                { modal: true, detail: runLogPath },
                continueAction
            );
            if (selection !== continueAction) {
                return false;
            }
        }

        const tracker = this.startTrackedRunLogWatcher(
            sessionKey,
            displayName,
            runLogPath,
            {
                initialFeaturePath: featurePath,
                expectedScenarioName
            }
        );
        this.setActiveTrackedRunForScenario(sessionKey, tracker.runLogKey);
        this.outputInfo(
            this.getRunOutputChannel(),
            this.t('Tracking scenario "{0}" by log file: {1}', displayName, runLogPath)
        );
        return true;
    }

    private async openFeatureFromTrackedLogSession(
        session: { sessionKey: string; displayName: string; featurePath: string; expectedScenarioName?: string },
        featurePathFromLog?: string
    ): Promise<void> {
        const candidatePaths: string[] = [];
        const tryAddCandidate = (candidate?: string) => {
            const normalized = candidate?.trim();
            if (!normalized) {
                return;
            }
            if (candidatePaths.includes(normalized)) {
                return;
            }
            candidatePaths.push(normalized);
        };

        tryAddCandidate(session.featurePath);
        tryAddCandidate(featurePathFromLog);
        if (session.expectedScenarioName) {
            tryAddCandidate(this.getScenarioBuildArtifact(session.expectedScenarioName)?.featurePath);
        }

        for (const candidatePath of candidatePaths) {
            if (!candidatePath) {
                continue;
            }
            if (path.extname(candidatePath).toLowerCase() !== '.feature') {
                continue;
            }
            if (!fs.existsSync(candidatePath)) {
                continue;
            }

            const opened = await this.openFeatureAtLineInEditor(candidatePath, 1);
            if (opened) {
                return;
            }
        }

        const referencePath = featurePathFromLog?.trim() || session.featurePath?.trim();
        const featureBaseName = referencePath
            ? path.basename(referencePath, path.extname(referencePath))
            : '';
        if (!featureBaseName) {
            return;
        }

        let workspaceMatches: vscode.Uri[] = [];
        try {
            const pattern = `**/${featureBaseName}.feature`;
            workspaceMatches = await vscode.workspace.findFiles(pattern, '**/node_modules/**', 30);
        } catch {
            workspaceMatches = [];
        }
        if (workspaceMatches.length === 0) {
            return;
        }

        const scoredMatches = workspaceMatches
            .map(uri => {
                const candidatePath = uri.fsPath;
                const candidateNormalized = this.normalizeFilePathForComparison(candidatePath) || '';
                const normalizedExpectedScenarioName = session.expectedScenarioName
                    ? this.normalizeScenarioLookupKey(session.expectedScenarioName)
                    : '';
                let score = 0;

                if (referencePath && this.areFeaturePathsEquivalentForTracking(referencePath, candidatePath)) {
                    score += 1000;
                }
                if (candidateNormalized.includes('feature_builds')) {
                    score += 100;
                }
                if (normalizedExpectedScenarioName && candidateNormalized.includes(normalizedExpectedScenarioName)) {
                    score += 20;
                }
                score -= candidatePath.length / 1000;

                return { candidatePath, score };
            })
            .sort((left, right) => right.score - left.score);

        const bestCandidate = scoredMatches[0]?.candidatePath;
        if (!bestCandidate) {
            return;
        }
        await this.openFeatureAtLineInEditor(bestCandidate, 1);
    }

    private async switchTrackedScenarioRun(
        sessionKey: string,
        options?: {
            displayName?: string;
            includeInternalRun?: boolean;
        }
    ): Promise<void> {
        this.pruneScenarioBuildArtifactsByCache();
        const displayName = options?.displayName?.trim() || sessionKey;
        const includeInternalRun = options?.includeInternalRun === true;

        type TrackedRunQuickPickItem = vscode.QuickPickItem & {
            itemKind: 'internal' | 'tracked';
            runKey?: string;
            runLogPath?: string;
        };

        const items: TrackedRunQuickPickItem[] = [];
        const activeTracked = this.getActiveTrackedRunForScenario(sessionKey);
        const internalState = this._scenarioExecutionStates.get(sessionKey);
            const internalRunLogPath = internalState?.runLogPath?.trim();
        if (includeInternalRun && internalRunLogPath) {
            items.push({
                itemKind: 'internal',
                label: this.t('VS Code launched run'),
                description: this.getRunStatusLabel(internalState?.status || 'idle'),
                detail: internalRunLogPath,
                picked: !activeTracked
            });
        }

        const trackedRuns = this.getTrackedRunsMapForScenario(sessionKey);
        if (trackedRuns) {
            const sortedTrackedRuns = Array.from(trackedRuns.values())
                .sort((left, right) => right.updatedAt - left.updatedAt);
            for (const trackedRun of sortedTrackedRuns) {
                const isActive = activeTracked?.runLogKey === trackedRun.runLogKey;
                items.push({
                    itemKind: 'tracked',
                    runKey: trackedRun.runLogKey,
                    runLogPath: trackedRun.runLogPath,
                    label: isActive
                        ? `$(check) ${this.t('Tracked run')}`
                        : this.t('Tracked run'),
                    description: this.getRunStatusLabel(trackedRun.status),
                    detail: trackedRun.runLogPath,
                    picked: isActive
                });
            }
        }

        if (items.length === 0) {
            kotUi.showInformationMessage(
                this.t('No tracked runs are available for scenario "{0}".', displayName)
            );
            return;
        }

        const picked = await vscode.window.showQuickPick<TrackedRunQuickPickItem>(items, {
            title: this.t('Select tracked run for scenario "{0}"', displayName),
            placeHolder: this.t('Choose run log to show progress and failures for this scenario.'),
            matchOnDescription: true,
            matchOnDetail: true,
            ignoreFocusOut: true
        });
        if (!picked) {
            return;
        }

        if (picked.itemKind === 'internal') {
            this.setActiveTrackedRunForScenario(sessionKey, undefined);
            return;
        }

        const runKey = picked.runKey;
        if (!runKey) {
            return;
        }
        this.setActiveTrackedRunForScenario(sessionKey, runKey);
        void this.pollTrackedRunLogWatcher(sessionKey, runKey);
    }

    private async openRunScenarioLog(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<void> {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!runtimeKey) {
            return;
        }
        let runLogPath = this.getSelectedRunLogPathForScenario(runtimeKey)?.trim();
        if (!runLogPath) {
            const trackedRuns = this.getTrackedRunsMapForScenario(runtimeKey);
            if (trackedRuns && trackedRuns.size > 0) {
                const fallbackRun = Array.from(trackedRuns.values())
                    .sort((left, right) => right.updatedAt - left.updatedAt)[0];
                if (fallbackRun) {
                    this.setActiveTrackedRunForScenario(
                        runtimeKey,
                        fallbackRun.runLogKey,
                        { refreshHighlights: true, notifyWebview: false }
                    );
                    runLogPath = fallbackRun.runLogPath;
                }
            }
        }

        if (!runLogPath) {
            kotUi.showInformationMessage(
                this.t('No run log is available yet for scenario "{0}".', scenarioName)
            );
            return;
        }

        if (!fs.existsSync(runLogPath)) {
            kotUi.showWarningMessage(
                this.t('Run log file not found at path: {0}', runLogPath)
            );
            return;
        }

        const logUri = vscode.Uri.file(runLogPath);
        try {
            const document = await vscode.workspace.openTextDocument(logUri);
            await vscode.window.showTextDocument(document, { preview: false });

            const outputChannel = this.getRunOutputChannel();
            this.outputInfo(outputChannel, this.t('Opened run log for scenario "{0}".', scenarioName));
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to open run log file "{0}": {1}', runLogPath, error?.message || String(error))
            );
        }
    }

    public async openRunScenarioLogFromCommand(scenarioName: string, scenarioKey?: ScenarioRuntimeKey): Promise<void> {
        const normalizedName = typeof scenarioName === 'string' ? scenarioName.trim() : '';
        if (!normalizedName) {
            return;
        }
        await this.openRunScenarioLog(normalizedName, scenarioKey);
    }

    public async openFailedNestedScenarioFromCommand(scenarioName: string, scenarioKey?: ScenarioRuntimeKey,
        source?: { featurePath: string; lineNumber: number }): Promise<void> {
        const normalizedName = typeof scenarioName === 'string' ? scenarioName.trim() : '';
        if (!normalizedName) {
            return;
        }

        if (source) {
            await this.ensureFreshScenarioCatalog();
            if (await this.openCompilerSourceAtFeatureLine(source.featurePath, source.lineNumber)) { return; }
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(source.featurePath));
            const nested = getFeatureNestedScenarioContextAtLine(document, source.lineNumber - 1);
            if (nested) { await this.openScenarioByNameFromCache(nested.scenarioName); }
            return;
        }

        const runtimeKey = this.resolveRuntimeKeyForScenario(normalizedName, scenarioKey);
        const failedStep = runtimeKey ? this._failedFeatureStepHighlights.get(runtimeKey) : undefined;
        if (failedStep?.featurePath && failedStep.featureLineNumber
            && await this.openCompilerSourceAtFeatureLine(failedStep.featurePath, failedStep.featureLineNumber)) { return; }
        const nestedScenarioName = await this.getFailedNestedScenarioName(normalizedName, scenarioKey);
        if (!nestedScenarioName) {
            kotUi.showInformationMessage(
                this.t('Failed nested scenario is not available for scenario "{0}".', normalizedName)
            );
            return;
        }

        await this.openScenarioByNameFromCache(nestedScenarioName);
    }

    private async openFeatureAtLineInEditor(featurePath: string, featureLineNumber: number): Promise<boolean> {
        if (!featurePath || !fs.existsSync(featurePath)) {
            return false;
        }

        try {
            const featureUri = vscode.Uri.file(featurePath);
            const document = await vscode.workspace.openTextDocument(featureUri);
            const lineIndex = Math.min(Math.max(0, featureLineNumber - 1), Math.max(0, document.lineCount - 1));
            const lineRange = document.lineAt(lineIndex).range;
            const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
            editor.selection = new vscode.Selection(lineRange.start, lineRange.end);
            editor.revealRange(lineRange, vscode.TextEditorRevealType.InCenter);
            return true;
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to open feature file "{0}": {1}', featurePath, error?.message || String(error))
            );
            return false;
        }
    }

    public async openCompilerSourceFromFeatureEditor(editor: vscode.TextEditor): Promise<boolean> {
        if (editor.document.uri.scheme !== 'file' || path.extname(editor.document.uri.fsPath).toLowerCase() !== '.feature') { return false; }
        await this.ensureFreshScenarioCatalog();
        return this.openCompilerSourceAtFeatureLine(editor.document.uri.fsPath, editor.selection.active.line + 1);
    }

    public async resolveCompilerSourceFromFeature(
        featureUri: vscode.Uri, featureLineNumber: number, token?: vscode.CancellationToken
    ): Promise<vscode.Location | null> {
        if (featureUri.scheme !== 'file' || path.extname(featureUri.fsPath).toLowerCase() !== '.feature' || token?.isCancellationRequested) { return null; }
        try {
            const featurePath = featureUri.fsPath;
            const mapPath = featurePath.slice(0, -path.extname(featurePath).length) + '.str';
            const sourceMap = parseCompilerSourceMap(await fs.promises.readFile(mapPath, 'utf8'));
            const location = findCompilerSourceLocation(sourceMap, featureLineNumber);
            if (!location || token?.isCancellationRequested) { return null; }
            const matches = this.getScenarioCatalog()?.all.filter(info => info.uid?.toLowerCase() === location.scenarioUid.toLowerCase()) ?? [];
            if (matches.length !== 1) { return null; }
            const sourceUri = matches[0].yamlFileUri;
            const pair = path.basename(sourceUri.fsPath) === 'meta.yaml' ? await (await import('./spprScenarioFiles.js')).resolveScenarioSourceUris(sourceUri) : undefined;
            const document = await vscode.workspace.openTextDocument(pair?.scriptUri ?? sourceUri);
            const body = getCompilerScenarioBody(pair ? await (await import('./spprScenarioFiles.js')).readScenarioSource(sourceUri) : document.getText());
            if (!body || location.sourceBodyLineNumber > body.lines.length || token?.isCancellationRequested) { return null; }
            const line = (pair ? 0 : body.startLine) + location.sourceBodyLineNumber - 1;
            return new vscode.Location(document.uri, document.lineAt(line).range);
        } catch { return null; }
    }

    private async openCompilerSourceAtFeatureLine(featurePath: string, featureLineNumber: number): Promise<boolean> {
        const location = await this.resolveCompilerSourceFromFeature(vscode.Uri.file(featurePath), featureLineNumber);
        if (!location) { return false; }
        try {
            const document = await vscode.workspace.openTextDocument(location.uri);
            const range = location.range;
            const editor = await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
            editor.selection = new vscode.Selection(range.start, range.end);
            editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
            return true;
        } catch { return false; }
    }

    private async openScenarioRunStepInFeature(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<void> {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!runtimeKey) {
            return;
        }
        const failedHighlight = this._failedFeatureStepHighlights.get(runtimeKey);
        if (failedHighlight?.featureLineNumber && failedHighlight.featurePath) {
            await this.openFailedStepInFeature(scenarioName, scenarioKey);
            return;
        }

        const runningHighlight = this._runningFeatureStepHighlights.get(runtimeKey);
        if (runningHighlight?.featureLineNumber && runningHighlight.featurePath) {
            const opened = await this.openCompilerSourceAtFeatureLine(runningHighlight.featurePath, runningHighlight.featureLineNumber)
                || await this.openFeatureAtLineInEditor(runningHighlight.featurePath, runningHighlight.featureLineNumber);
            if (opened) {
                return;
            }
        }

        await this.openScenarioFeatureInEditor(scenarioName, scenarioKey);
    }

    private async openScenarioFeatureInEditor(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<void> {
        this.pruneScenarioBuildArtifactsByCache();

        const artifact = this.getScenarioBuildArtifact(scenarioName, scenarioKey);
        const featurePath = artifact?.featurePath?.trim();
        if (!featurePath) {
            kotUi.showWarningMessage(
                this.t('Feature artifact is not available for scenario "{0}". Build tests first.', scenarioName)
            );
            return;
        }

        if (!fs.existsSync(featurePath)) {
            kotUi.showWarningMessage(
                this.t('Feature file not found at path: {0}', featurePath)
            );
            return;
        }

        await this.openFeatureAtLineInEditor(featurePath, 1);
    }

    private async openScenarioJsonArtifactInEditor(
        scenarioName: string,
        variant: VanessaJsonVariant,
        scenarioKey?: ScenarioRuntimeKey,
        expectedJsonPath?: string
    ): Promise<void> {
        this.pruneScenarioBuildArtifactsByCache();

        const artifact = this.getScenarioBuildArtifact(scenarioName, scenarioKey);
        if (!artifact || (!artifact.jsonPath && !artifact.combinedJsonPath)) {
            kotUi.showWarningMessage(
                this.t('JSON artifact is not available for scenario "{0}". Build tests first.', scenarioName)
            );
            return;
        }

        let jsonPath = this.builtVanessaSettingsPath(artifact, variant)?.trim();
        if (expectedJsonPath !== undefined && jsonPath !== expectedJsonPath) {
            throw new Error(this.t('The test artifact or Vanessa settings changed.'));
        }

        if (variant === 'combined' && !jsonPath && artifact.jsonPath) {
            const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
            jsonPath = await this.createCombinedScenarioJsonArtifact(
                scenarioName,
                artifact.jsonPath,
                workspaceRootPath
            ) || '';
            artifact.combinedJsonPath = jsonPath || undefined;
            this.sendRunArtifactsStateToWebview();
        }

        if (!jsonPath) {
            kotUi.showWarningMessage(
                variant === 'original' ? this.t('JSON artifact is not available for scenario "{0}". Build tests first.', scenarioName)
                    : this.t('Combined JSON artifact is not available for scenario "{0}". Rebuild tests first.', scenarioName)
            );
            return;
        }

        if (!fs.existsSync(jsonPath)) {
            kotUi.showWarningMessage(
                this.t('JSON file not found at path: {0}', jsonPath)
            );
            return;
        }

        try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(jsonPath));
            await vscode.window.showTextDocument(document, { preview: false });
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to open JSON file "{0}": {1}', jsonPath, error?.message || String(error))
            );
        }
    }

    private async openScenarioByNameFromCache(scenarioName: string): Promise<boolean> {
        const normalizedName = scenarioName.trim();
        if (!normalizedName) {
            return false;
        }

        const catalog = await this.ensureFreshScenarioCatalog();
        const targetUri = await findFileByName(normalizedName, catalog);
        if (!targetUri) {
            if ((catalog.byName.get(normalizedName)?.length || 0) <= 1) {
                kotUi.showInformationMessage(this.t('File for "{0}" not found.', normalizedName));
            }
            return false;
        }

        try {
            const pair = path.basename(targetUri.fsPath) === 'meta.yaml' ? await (await import('./spprScenarioFiles.js')).resolveScenarioSourceUris(targetUri) : undefined;
            const document = await vscode.workspace.openTextDocument(pair?.scriptUri ?? targetUri);
            await vscode.window.showTextDocument(document, { preview: false, preserveFocus: false });
            return true;
        } catch (error: any) {
            kotUi.showErrorMessage(
                this.t('Failed to open file: {0}', error?.message || String(error))
            );
            return false;
        }
    }

    private async openFailedStepInFeature(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<string | null> {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!runtimeKey) {
            return null;
        }
        const failedHighlight = this._failedFeatureStepHighlights.get(runtimeKey);
        const fallbackFeaturePath = this.getScenarioBuildArtifact(scenarioName, scenarioKey)?.featurePath?.trim() || '';
        const featurePath = failedHighlight?.featurePath || fallbackFeaturePath;
        const featureLineNumber = failedHighlight?.featureLineNumber;

        if (!featurePath || !featureLineNumber) {
            kotUi.showInformationMessage(
                this.t('Failed step location is not available for scenario "{0}".', scenarioName)
            );
            return null;
        }
        if (!fs.existsSync(featurePath)) {
            kotUi.showWarningMessage(
                this.t('Feature file not found at path: {0}', featurePath)
            );
            return null;
        }

        const opened = await this.openCompilerSourceAtFeatureLine(featurePath, featureLineNumber)
            || await this.openFeatureAtLineInEditor(featurePath, featureLineNumber);
        if (!opened) {
            return null;
        }

        try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(featurePath));
            const lineIndex = Math.min(Math.max(0, featureLineNumber - 1), Math.max(0, document.lineCount - 1));
            const nestedScenarioContext = getFeatureNestedScenarioContextAtLine(document, lineIndex);
            return nestedScenarioContext?.scenarioName || null;
        } catch {
            return null;
        }
    }

    private async getFailedNestedScenarioName(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<string | null> {
        const runtimeKey = this.resolveRuntimeKeyForScenario(scenarioName, scenarioKey);
        if (!runtimeKey) {
            return null;
        }
        const failedHighlight = this._failedFeatureStepHighlights.get(runtimeKey);
        const featurePath = failedHighlight?.featurePath?.trim();
        const featureLineNumber = failedHighlight?.featureLineNumber;
        if (!featurePath || !featureLineNumber || !fs.existsSync(featurePath)) {
            return null;
        }

        try {
            const document = await vscode.workspace.openTextDocument(vscode.Uri.file(featurePath));
            const lineIndex = Math.min(Math.max(0, featureLineNumber - 1), Math.max(0, document.lineCount - 1));
            const nestedScenarioContext = getFeatureNestedScenarioContextAtLine(document, lineIndex);
            return nestedScenarioContext?.scenarioName || null;
        } catch {
            return null;
        }
    }

    private async showRunFailureMessageWithActions(
        scenarioName: string,
        errorMessage: string,
        runLogPath: string | undefined,
        scenarioKey: ScenarioRuntimeKey
    ): Promise<void> {
        const openFailedStepAction = this.t('Open failed step');
        const openFailedNestedScenarioAction = this.t('Open failed nested scenario');
        const openRunLogAction = this.t('Open run log');

        const hasFailedStep = this._failedFeatureStepHighlights.has(scenarioKey);
        const nestedScenarioName = hasFailedStep
            ? await this.getFailedNestedScenarioName(scenarioName, scenarioKey)
            : null;
        const canOpenRunLog = !!(runLogPath && fs.existsSync(runLogPath));

        const actions: string[] = [];
        if (hasFailedStep) {
            actions.push(openFailedStepAction);
        }
        if (nestedScenarioName) {
            actions.push(openFailedNestedScenarioAction);
        }
        if (canOpenRunLog) {
            actions.push(openRunLogAction);
        }

        const selection = await kotUi.showErrorMessage(
            this.t('Failed to launch Vanessa for "{0}": {1}', scenarioName, errorMessage),
            ...actions
        );
        if (!selection) {
            return;
        }

        if (selection === openFailedStepAction) {
            await this.openFailedStepInFeature(scenarioName, scenarioKey);
            return;
        }
        if (selection === openFailedNestedScenarioAction && nestedScenarioName) {
            await this.openScenarioByNameFromCache(nestedScenarioName);
            return;
        }
        if (selection === openRunLogAction) {
            await this.openRunScenarioLog(scenarioName, scenarioKey);
        }
    }

    private builtVanessaSettingsPath(artifact: ScenarioBuildArtifact, variant?: VanessaJsonVariant): string | undefined {
        if (variant === 'original') { return artifact.jsonPath; }
        if (variant === 'combined') { return artifact.combinedJsonPath; }
        return artifact.combinedJsonPath || artifact.jsonPath;
    }

    private async readBuiltVanessaSettings(scenarioName: string, artifact: ScenarioBuildArtifact, variant?: VanessaJsonVariant, expectedJsonPath?: string) {
        const featurePath = artifact.featurePath;
        if (!featurePath && !variant) { throw new Error(this.t('Build a feature before using managed Vanessa execution.')); }
        const settingsPath = this.builtVanessaSettingsPath(artifact, variant);
        if (expectedJsonPath !== undefined && settingsPath !== expectedJsonPath) { throw new Error(this.t('The test artifact or Vanessa settings changed.')); }
        if (!settingsPath) { throw new Error(this.t('The test has no Vanessa launch JSON. Build it or choose launch settings first.')); }
        // Applying a specific JSON also works for builds that produced settings without a feature.
        const filePath = featurePath || settingsPath;
        const [sourceText, settingsText] = await Promise.all([fs.promises.readFile(filePath, 'utf8'), fs.promises.readFile(settingsPath, 'utf8')]);
        const isCurrent = () => {
            try {
                const current = this.getScenarioBuildArtifact(scenarioName, artifact.scenarioKey);
                return !this._isBuildInProgress && !!current && current.featurePath === featurePath && this.builtVanessaSettingsPath(current, variant) === settingsPath
                    && fs.readFileSync(filePath, 'utf8') === sourceText && fs.readFileSync(settingsPath, 'utf8') === settingsText;
            } catch { return false; }
        };
        const basePath = (artifact.sourceUri && vscode.workspace.getWorkspaceFolder(artifact.sourceUri)?.uri.fsPath)
            ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
        const configurationKey = createHash('sha256').update(JSON.stringify([settingsPath, settingsText, basePath])).digest('hex');
        return { filePath, sourceText, isCurrent, configurationKey, settings: { parameters: settingsText.replace(/^\uFEFF/u, ''), basePath, configurationKey } };
    }

    private async runScenarioInVanessaManaged(scenarioName: string, targetKind: 'feature' | 'json', targetPath: string,
        artifact: ScenarioBuildArtifact): Promise<VanessaManagedRunResult> {
        if (!this._vanessaManagedRunner) { throw new Error(this.t('Build a feature before using managed Vanessa execution.')); }
        const request = await this.readBuiltVanessaSettings(scenarioName, artifact);
        const standalone = this._standaloneFeatureArtifacts?.has(artifact.scenarioKey);
        return this._vanessaManagedRunner({ ...request,
            spprTestName: standalone ? undefined : scenarioName,
            planInfobase: standalone ? undefined : () => this.planConnectedInfobase(artifact, request.settings.basePath,
                request.settings.parameters, request.isCurrent),
            launch: async (port, preparedTarget) => await this.runScenarioInVanessaBuiltIn(scenarioName, targetKind, targetPath, artifact,
                { mcpPort: port, isCurrent: request.isCurrent, preparedTarget }) === 'started' });
    }

    private async runScenarioInVanessa(
        scenarioName: string,
        scenarioKey?: ScenarioRuntimeKey
    ): Promise<void> {
        if (this._isBuildInProgress) {
            kotUi.showWarningMessage(this.t('Please wait for the current build to finish.'));
            return;
        }

        if (this.isScenarioRunInProgress(scenarioName, scenarioKey)) {
            kotUi.showWarningMessage(this.t('Scenario "{0}" is already running.', scenarioName));
            return;
        }

        this.pruneScenarioBuildArtifactsByCache();
        const artifact = this.getScenarioBuildArtifact(scenarioName, scenarioKey);
        if (!artifact || (!artifact.featurePath && !artifact.jsonPath)) {
            kotUi.showWarningMessage(this.t('No build artifacts found for scenario "{0}". Build tests first.', scenarioName));
            return;
        }

        const launchTarget = this.resolveScenarioLaunchTarget(scenarioName, artifact, undefined, true);
        if (!launchTarget) {
            return;
        }
        const targetPath = launchTarget.targetPath;
        const targetKind = launchTarget.targetKind;

        if (this._staleBuiltScenarioNames.has(artifact.scenarioKey)) {
            const continueRun = this.t('Run anyway');
            const selection = await kotUi.showWarningMessage(
                this.t('Artifacts for "{0}" may be outdated because related scenarios changed after build.', scenarioName),
                { modal: true },
                continueRun
            );
            if (selection !== continueRun) {
                return;
            }
        }

        const config = workspaceSettings.getConfiguration('kotTestToolkit');
        const commandTemplate = (config.get<string>('runVanessa.commandTemplate') || '').trim();
        const workspaceRootPath = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
        const featurePath = artifact.featurePath || '';
        const jsonPath = artifact.combinedJsonPath || artifact.jsonPath || '';
        const outputChannel = this.getRunOutputChannel();
        const launchModeUsed: 'builtIn' | 'template' = commandTemplate ? 'template' : 'builtIn';
        const runLogPath = jsonPath && fs.existsSync(jsonPath)
            ? this.resolveVanessaLogPathFromJson(jsonPath, workspaceRootPath)
            : undefined;

        this._scenarioLastLaunchContexts.set(artifact.scenarioKey, {
            scenarioName,
            targetKind,
            targetPath,
            launchMode: launchModeUsed,
            updatedAt: Date.now()
        });
        outputChannel.clear();
        if (this.shouldShowVanessaOutputPanel()) {
            outputChannel.show(true);
        }
        this.setScenarioExecutionState(
            scenarioName,
            'running',
            this.t('Run in progress'),
            undefined,
            artifact.scenarioKey
        );

        if (!commandTemplate) {
            try {
                if (config.get<string>('runVanessa.executionMode', 'mcp') === 'mcp') {
                    const outcome = await this.runScenarioInVanessaManaged(scenarioName, targetKind, targetPath, artifact);
                    if (outcome === 'failed') { throw new Error(this.t('Vanessa reported a failed test. Inspect the highlighted step for details.')); }
                    this.setScenarioExecutionState(scenarioName, outcome === 'passed' ? 'passed' : 'idle',
                        outcome === 'passed' ? this.t('Last run passed') : undefined, undefined, artifact.scenarioKey);
                    if (outcome === 'unknown') { kotUi.showWarningMessage(this.t('The MCP run result is not confirmed. Inspect Vanessa before running again.')); }
                    else if (outcome === 'stopped') { kotUi.showInformationMessage(this.t('Execution stopped. Vanessa remains open; use Control Vanessa to continue from a confirmed breakpoint.')); }
                    return;
                }
                const launchStatus = await this.runScenarioInVanessaBuiltIn(scenarioName, targetKind, targetPath, artifact);
                if (launchStatus === 'started') {
                    this.setScenarioExecutionState(scenarioName, 'passed', this.t('Last run passed'), runLogPath, artifact.scenarioKey);
                    this.outputInfo(outputChannel, this.t('Scenario run finished successfully: "{0}"', scenarioName));
                    kotUi.showInformationMessage(
                        this.t('Vanessa launch completed for scenario "{0}".', scenarioName)
                    );
                } else if (launchStatus === 'skipped') {
                    this.setScenarioExecutionState(scenarioName, 'idle', undefined, undefined, artifact.scenarioKey);
                    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(targetPath));
                    kotUi.showInformationMessage(
                        this.t('Built-in launch was skipped. Opened {0} artifact for "{1}".', targetKind, scenarioName)
                    );
                } else {
                    this.setScenarioExecutionState(scenarioName, 'idle', undefined, undefined, artifact.scenarioKey);
                }
            } catch (error: any) {
                const errorMessage = error?.message || String(error);
                this.setScenarioExecutionState(scenarioName, 'failed', errorMessage, runLogPath, artifact.scenarioKey);
                this.outputError(outputChannel, this.t('Scenario run failed: "{0}" -> {1}', scenarioName, errorMessage), error);
                this.appendScenarioRunLogReference(outputChannel, scenarioName, runLogPath);
                await this.showRunFailureMessageWithActions(
                    scenarioName,
                    errorMessage,
                    runLogPath,
                    artifact.scenarioKey
                );
            }
            return;
        }

        const jsonPathForTemplate = jsonPath;
        const command = this.applyCommandTemplate(commandTemplate, {
            scenarioName,
            scenarioNameQuoted: this.quoteForShell(scenarioName),
            featurePath,
            featurePathQuoted: featurePath ? this.quoteForShell(featurePath) : '',
            jsonPath: jsonPathForTemplate,
            jsonPathQuoted: jsonPathForTemplate ? this.quoteForShell(jsonPathForTemplate) : '',
            workspaceRoot: workspaceRootPath,
            workspaceRootQuoted: this.quoteForShell(workspaceRootPath)
        });

        this.outputInfo(outputChannel, this.t('Starting Vanessa Automation launch for "{0}"...', scenarioName));
        this.outputAdvanced(outputChannel, this.t('Resolved launch command: {0}', command));
        if (jsonPathForTemplate && fs.existsSync(jsonPathForTemplate)) {
            this.cleanupVanessaRunLogFileBeforeRun(jsonPathForTemplate, workspaceRootPath, outputChannel);
            this.cleanupVanessaStatusFileBeforeRun(jsonPathForTemplate, workspaceRootPath, outputChannel);
        }
        this.attachRunLogToRunningScenario(artifact.scenarioKey, scenarioName, runLogPath);

        let templateStdoutData = '';
        let templateStderrData = '';
        let effectiveRunLogPath = runLogPath;
        try {
            await new Promise<void>((resolve, reject) => {
                const child = cp.spawn(command, [], {
                    cwd: workspaceRootPath,
                    shell: true,
                    windowsHide: true
                });

                child.stdout?.on('data', data => {
                    templateStdoutData += data.toString();
                });
                child.stderr?.on('data', data => {
                    templateStderrData += data.toString();
                });

                child.on('error', error => {
                    reject(error);
                });
                child.on('close', code => {
                    if (code === 0) {
                        resolve();
                    } else {
                        reject(new Error(this.t('Launch command exited with code {0}.', String(code))));
                    }
                });
            });

            if (jsonPathForTemplate && fs.existsSync(jsonPathForTemplate)) {
                effectiveRunLogPath = this.resolveVanessaLogPathFromJson(jsonPathForTemplate, workspaceRootPath) || runLogPath;
            }
            if (effectiveRunLogPath) {
                const logValidation = this.validateRunLogForFailedSummary(effectiveRunLogPath, outputChannel);
                if (!logValidation.ok) {
                    throw new Error(logValidation.message);
                }
            }

            this.setScenarioExecutionState(scenarioName, 'passed', this.t('Last run passed'), effectiveRunLogPath, artifact.scenarioKey);
            this.outputInfo(outputChannel, this.t('Scenario run finished successfully: "{0}"', scenarioName));
            kotUi.showInformationMessage(
                this.t('Vanessa launch completed for scenario "{0}".', scenarioName)
            );
        } catch (error: any) {
            const errorMessage = error?.message || String(error);
            this.setScenarioExecutionState(scenarioName, 'failed', errorMessage, effectiveRunLogPath, artifact.scenarioKey);
            this.appendProcessOutputTail(outputChannel, `Vanessa template launch (${scenarioName})`, templateStdoutData, templateStderrData);
            this.outputError(outputChannel, this.t('Vanessa launch failed: {0}', errorMessage), error);
            this.outputError(outputChannel, this.t('Scenario run failed: "{0}" -> {1}', scenarioName, errorMessage));
            this.appendScenarioRunLogReference(outputChannel, scenarioName, effectiveRunLogPath);
            await this.showRunFailureMessageWithActions(
                scenarioName,
                errorMessage,
                effectiveRunLogPath,
                artifact.scenarioKey
            );
        }
    }

}
