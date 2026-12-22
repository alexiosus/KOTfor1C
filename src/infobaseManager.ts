import { launcherAvailable, launcherEnabled, launcherSettings, launcherVisibleIn, registrationConsent } from './infobaseMode';
import { kotWorkspace, kotWindow, assertKotPath, hasKotInteraction } from './kotInteraction';
import * as cp from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { managedInfobaseRuntimeTracker } from './infobaseRuntimeTracker';
import { templateCreationArguments } from './oneCInfobaseTemplates';
import { getFormExplorerBuilderPaths } from './formExplorerBuilder';
import { getFormExplorerSnapshotPath } from './formExplorerPaths';
import { parseFormExplorerSnapshotText } from './formExplorerTypes';
import {
    discoverLauncherInfobases,
    pickLauncherEntries,
    unregisterInfobasesFromLauncher,
    registerInfobaseInLauncher,
    prepareLauncherUpdate,
    updateInfobaseInLauncher,
    unregisterInfobaseFromLauncher
} from './infobasePicker';
import { getTranslator, type Translator } from './localization';
import {
    buildFileInfobaseConnectionArgument,
    buildInfobaseConnectionArgument,
    buildServerInfobaseConnectionArgument,
    coerceInfobaseConnection,
    describeInfobaseConnection,
    getFileInfobasePath,
    isHostAccessibleFileInfobasePath,
    isWindowsAbsolutePath,
    normalizeInfobaseConnectionIdentity,
    normalizeInfobaseReference,
    type OneCInfobaseConnection
} from './oneCInfobaseConnection';
import {
    ConfiguredOneCPlatform,
    ensureOneCPlatformsCatalogInitialized,
    normalizeOneCClientExePath,
    resolveOneCDesignerExePath,
    resolveOneCPlatformForLaunch
} from './oneCPlatform';
import { ensureSharedStartupInfobaseReady, getSharedStartupInfobasePaths } from './startupInfobase';
import { resolveSharedStartupPlatform } from './sharedStartupPlatform';
import { formatProcessCommandForDisplay } from './processCommandDisplay';
import { buildDestructiveInfobaseImportConfirmation } from './infobaseDestructiveConfirmation';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

const INFOBASE_MANAGER_OUTPUT_CHANNEL_NAME = 'KOT Infobase Manager';
export const INFOBASE_MANAGER_MANUAL_ORDER_KEY = 'infobaseManager.manualOrder';
const INFOBASE_MANAGER_METADATA_KEY = 'infobaseManager.metadataByPath';
const INFOBASE_MANAGER_MANUAL_ENTRIES_KEY = 'infobaseManager.manualEntries';
const RUN_VANESSA_CUSTOM_INFOBASE_KEY = 'runVanessa.customInfobaseByScenario';
const INFOBASE_MARKER_FILE_NAME = '1Cv8.1CD';

export type ManagedInfobaseKind = OneCInfobaseConnection['kind'];
export type ManagedInfobaseRole = 'startup' | 'vanessa' | 'formExplorer' | 'snapshot';
export type ManagedInfobaseSource = 'launcher' | 'runtime' | 'manual' | 'imported' | 'snapshot' | 'workspaceState' | 'profile';
export type ManagedInfobaseState = 'ready' | 'empty' | 'dirty' | 'missing';
export type ManagedInfobaseStateHint = Exclude<ManagedInfobaseState, 'missing'>;
export type ManagedInfobaseLogKind = 'file' | 'directory';
export type ManagedInfobaseStartupParametersMode = 'none' | 'inherit' | 'custom';

export interface ManagedInfobaseLogTarget {
    label: string;
    targetPath: string;
    kind: ManagedInfobaseLogKind;
    description: string;
    exists: boolean;
}

export interface ManagedInfobaseRecord {
    id: string;
    infobaseKind: ManagedInfobaseKind;
    infobasePath: string;
    locationLabel: string;
    displayName: string;
    launcherName: string | null;
    launcherRegistered: boolean;
    exists: boolean;
    markerExists: boolean;
    state: ManagedInfobaseState;
    roles: readonly ManagedInfobaseRole[];
    sources: readonly ManagedInfobaseSource[];
    lastLaunchAt: string | null;
    lastLaunchKind: string | null;
    lastSnapshotPath: string | null;
    lastSnapshotAt: string | null;
    lastRunLogPath: string | null;
    lastRunLogAt: string | null;
    startupParametersMode: ManagedInfobaseStartupParametersMode;
    startupParameters: string | null;
    preferredPlatformClientExePath: string | null;
    logTargets: readonly ManagedInfobaseLogTarget[];
    hidden: boolean;
}

export interface ManagedInfobaseSelectionOptions {
    allowBuildOnly?: boolean;
    allowCreateNew?: boolean;
    placeHolder?: string;
    preferredInfobasePath?: string | null;
    allowedKinds?: ManagedInfobaseKind[];
}

export interface PromptNewInfobaseTargetResult {
    infobasePath: string;
    launcherRegistrationName: string;
}

export interface ManagedInfobaseMetadataPatch {
    displayName?: string | null;
    lastLaunchAt?: string | null;
    lastLaunchKind?: string | null;
    lastSnapshotPath?: string | null;
    lastSnapshotAt?: string | null;
    lastRunLogPath?: string | null;
    lastRunLogAt?: string | null;
    startupParametersMode?: ManagedInfobaseStartupParametersMode | null;
    startupParameters?: string | null;
    preferredPlatformClientExePath?: string | null;
    addRoles?: readonly ManagedInfobaseRole[];
    stateHint?: ManagedInfobaseStateHint | null;
    hidden?: boolean | null;
}

interface StoredManagedInfobaseMetadata {
    infobasePath: string;
    displayName?: string;
    lastLaunchAt?: string;
    lastLaunchKind?: string;
    lastSnapshotPath?: string;
    lastSnapshotAt?: string;
    lastRunLogPath?: string;
    lastRunLogAt?: string;
    startupParametersMode?: ManagedInfobaseStartupParametersMode;
    startupParameters?: string;
    preferredPlatformClientExePath?: string;
    roles?: ManagedInfobaseRole[];
    stateHint?: ManagedInfobaseStateHint;
    hidden?: boolean;
}

interface StoredManualInfobaseEntry {
    infobasePath: string;
    displayName?: string;
    addedAt?: string;
    imported?: boolean;
}

interface SnapshotObservation {
    infobasePath: string;
    displayName: string | null;
    snapshotPath: string;
    snapshotAt: string;
}

interface InfobaseAuthentication {
    username: string;
    password: string;
}

interface ManagedInfobaseLaunchOptions {
    preferredOneCClientExePath?: string | null;
    forcePlatformPicker?: boolean;
}

interface MutableManagedInfobaseRecord {
    id: string;
    infobaseKind: ManagedInfobaseKind;
    infobasePath: string;
    locationLabel: string;
    launcherName: string | null;
    launcherRegistered: boolean;
    displayNameHints: Set<string>;
    roles: Set<ManagedInfobaseRole>;
    sources: Set<ManagedInfobaseSource>;
    lastLaunchAt: string | null;
    lastLaunchKind: string | null;
    lastSnapshotPath: string | null;
    lastSnapshotAt: string | null;
    lastRunLogPath: string | null;
    lastRunLogAt: string | null;
    startupParametersMode: ManagedInfobaseStartupParametersMode;
    startupParameters: string | null;
    preferredPlatformClientExePath: string | null;
    stateHint: ManagedInfobaseStateHint | null;
    hiddenOverride: boolean | null;
}

let outputChannel: vscode.OutputChannel | null = null;
const INFOBASE_AUTH_CACHE = new Map<string, InfobaseAuthentication>();

function getWorkspaceRootPath(): string | null {
    return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || null;
}

function getInfobaseManagerOutputChannel(): vscode.OutputChannel {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel(INFOBASE_MANAGER_OUTPUT_CHANNEL_NAME);
    }

    return outputChannel;
}

function normalizePathForCompare(rawPath: string): string {
    return normalizeInfobaseConnectionIdentity(rawPath);
}

function normalizePlatformPathForCompare(rawPath: string): string {
    const normalizedPath = path.normalize(rawPath.trim());
    return process.platform === 'win32'
        ? normalizedPath.toLowerCase()
        : normalizedPath;
}

function normalizePreferredPlatformClientExePath(rawPath: string | null | undefined): string | null {
    const normalizedPath = normalizeOneCClientExePath(rawPath || '').trim();
    return normalizedPath || null;
}

function resolveConfiguredPlatformByClientPath(
    platforms: readonly ConfiguredOneCPlatform[],
    clientExePath: string | null | undefined
): ConfiguredOneCPlatform | null {
    const normalizedLookupPath = normalizePreferredPlatformClientExePath(clientExePath);
    if (!normalizedLookupPath) {
        return null;
    }

    const lookupKey = normalizePlatformPathForCompare(normalizedLookupPath);
    return platforms.find(platform => normalizePlatformPathForCompare(platform.clientExePath) === lookupKey) || null;
}

function normalizeInfobaseReferenceValue(rawValue: string): string {
    return normalizeInfobaseReference(rawValue);
}

function getInfobaseKind(rawValue: string): ManagedInfobaseKind {
    return coerceInfobaseConnection(rawValue).kind;
}

function getInfobaseLocationLabel(rawValue: string): string {
    return describeInfobaseConnection(rawValue);
}

function getFileInfobaseDirectory(rawValue: string): string | null {
    return getFileInfobasePath(rawValue);
}

function isFileInfobaseReference(rawValue: string): boolean {
    return getInfobaseKind(rawValue) === 'file';
}

function getInfobaseDisplayNameFallback(rawValue: string): string {
    const fileInfobasePath = getFileInfobaseDirectory(rawValue);
    if (fileInfobasePath) {
        const baseName = isWindowsAbsolutePath(fileInfobasePath)
            ? path.win32.basename(fileInfobasePath)
            : path.basename(fileInfobasePath);
        return baseName || fileInfobasePath;
    }

    return getInfobaseLocationLabel(rawValue) || rawValue;
}

function getInfobaseFileStem(rawValue: string, displayName?: string | null): string {
    const preferredName = sanitizeDisplayName(displayName || '');
    const baseName = preferredName || getInfobaseDisplayNameFallback(rawValue) || 'infobase';
    const sanitized = baseName.replace(/[^a-zA-Z0-9._-]+/g, '_');
    return sanitized || 'infobase';
}

function getInfobaseDefaultArtifactDirectory(rawValue: string, workspaceRootPath: string): string {
    const fileInfobasePath = getFileInfobaseDirectory(rawValue);
    return fileInfobasePath
        ? path.dirname(fileInfobasePath)
        : workspaceRootPath;
}

function resolveWorkspaceRelativePath(rawPath: string, workspaceRootPath: string | null): string {
    const trimmedPath = rawPath.trim();
    if (!trimmedPath) {
        return trimmedPath;
    }

    if (isWindowsAbsolutePath(trimmedPath)) {
        return path.win32.normalize(trimmedPath);
    }

    if (path.isAbsolute(trimmedPath) || !workspaceRootPath) {
        return path.resolve(trimmedPath);
    }

    return path.resolve(workspaceRootPath, trimmedPath);
}

function compareTimestampIso(left: string | null, right: string | null): number {
    const leftValue = left ? Date.parse(left) : 0;
    const rightValue = right ? Date.parse(right) : 0;
    return leftValue - rightValue;
}

function keepLatestTimestamp(current: string | null, candidate: string | null): string | null {
    if (!candidate) {
        return current;
    }
    if (!current) {
        return candidate;
    }
    return compareTimestampIso(current, candidate) >= 0 ? current : candidate;
}

function isTruthyText(value: string | null | undefined): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await fs.promises.access(targetPath, fs.constants.F_OK);
        return true;
    } catch {
        return false;
    }
}

async function directoryExists(targetPath: string): Promise<boolean> {
    try {
        return (await fs.promises.stat(targetPath)).isDirectory();
    } catch {
        return false;
    }
}

async function readUtf8File(filePath: string): Promise<string> {
    return fs.promises.readFile(filePath, 'utf8');
}

async function ensureDirectory(directoryPath: string): Promise<void> {
    await fs.promises.mkdir(directoryPath, { recursive: true });
}

async function copyDirectoryContents(
    sourcePath: string,
    destinationPath: string
): Promise<void> {
    await ensureDirectory(destinationPath);
    const entries = await fs.promises.readdir(sourcePath, { withFileTypes: true });
    for (const entry of entries) {
        await fs.promises.cp(
            path.join(sourcePath, entry.name),
            path.join(destinationPath, entry.name),
            {
                recursive: true,
                force: false,
                errorOnExist: true
            }
        );
    }
}

async function getDirectoryEntryCount(directoryPath: string): Promise<number> {
    try {
        const entries = await fs.promises.readdir(directoryPath);
        return entries.length;
    } catch {
        return 0;
    }
}

function sanitizeDisplayName(value: string): string {
    return value.replace(/[\r\n]+/g, ' ').trim();
}

function sanitizeStartupParameters(value: string | null | undefined): string | null {
    if (typeof value !== 'string') {
        return null;
    }

    const normalized = value.replace(/[\r\n]+/g, ' ').trim();
    return normalized || null;
}

function normalizeStartupParametersMode(
    value: string | null | undefined,
    startupParameters?: string | null
): ManagedInfobaseStartupParametersMode {
    if (value === 'none' || value === 'inherit' || value === 'custom') {
        return value;
    }

    return sanitizeStartupParameters(startupParameters) ? 'custom' : 'none';
}

function splitCommandLineArguments(rawValue: string | null | undefined): string[] {
    const source = sanitizeStartupParameters(rawValue);
    if (!source) {
        return [];
    }

    const result: string[] = [];
    let current = '';
    let quote: '"' | '\'' | null = null;

    for (let index = 0; index < source.length; index += 1) {
        const char = source[index];

        if (char === '\\' && quote && index + 1 < source.length) {
            current += source[index + 1];
            index += 1;
            continue;
        }

        if ((char === '"' || char === '\'') && (!quote || quote === char)) {
            quote = quote === char ? null : char;
            continue;
        }

        if (!quote && /\s/.test(char)) {
            if (current) {
                result.push(current);
                current = '';
            }
            continue;
        }

        current += char;
    }

    if (current) {
        result.push(current);
    }

    return result;
}

function stripDialogSuppressionArgs(args: string[]): string[] {
    return args.filter(arg => {
        const normalized = arg.trim().toLowerCase();
        return normalized !== '/disablestartupdialogs' && normalized !== '/disablestartupmessages';
    });
}

function getStoredMetadataMap(context: vscode.ExtensionContext): Record<string, StoredManagedInfobaseMetadata> {
    return { ...context.workspaceState.get<Record<string, StoredManagedInfobaseMetadata>>(INFOBASE_MANAGER_METADATA_KEY, {}) };
}

async function saveStoredMetadataMap(
    context: vscode.ExtensionContext,
    value: Record<string, StoredManagedInfobaseMetadata>
): Promise<void> {
    await context.workspaceState.update(INFOBASE_MANAGER_METADATA_KEY, value);
}

function getStoredManualEntries(context: vscode.ExtensionContext): StoredManualInfobaseEntry[] {
    const rawEntries = context.workspaceState.get<StoredManualInfobaseEntry[]>(INFOBASE_MANAGER_MANUAL_ENTRIES_KEY, []);
    return Array.isArray(rawEntries)
        ? rawEntries.filter(entry => isTruthyText(entry?.infobasePath))
        : [];
}

async function saveStoredManualEntries(
    context: vscode.ExtensionContext,
    entries: StoredManualInfobaseEntry[]
): Promise<void> {
    await context.workspaceState.update(INFOBASE_MANAGER_MANUAL_ENTRIES_KEY, entries);
}

async function saveRunVanessaCustomInfobaseMap(
    context: vscode.ExtensionContext,
    value: Record<string, string>
): Promise<void> {
    const stored = context.workspaceState.get<{ version?: unknown }>(RUN_VANESSA_CUSTOM_INFOBASE_KEY);
    await context.workspaceState.update(RUN_VANESSA_CUSTOM_INFOBASE_KEY,
        stored?.version === 2 ? { version: 2, byKey: value } : value);
}

function getStoredManagedInfobaseMetadata(
    context: vscode.ExtensionContext,
    infobasePath: string
): StoredManagedInfobaseMetadata | null {
    const trimmedPath = infobasePath.trim();
    if (!trimmedPath) {
        return null;
    }

    const metadataMap = getStoredMetadataMap(context);
    return metadataMap[normalizePathForCompare(trimmedPath)] || null;
}

function getConfiguredGlobalStartupParameters(): string | null {
    return sanitizeStartupParameters(
        workspaceSettings.getConfiguration('kotTestToolkit').get<string>('startupParams.parameters')
        || ''
    );
}

export function getManagedInfobaseStartupParameters(
    context: vscode.ExtensionContext,
    infobasePath: string
): string | null {
    const storedMetadata = getStoredManagedInfobaseMetadata(context, infobasePath);
    const mode = normalizeStartupParametersMode(
        storedMetadata?.startupParametersMode,
        storedMetadata?.startupParameters
    );
    if (mode === 'inherit') {
        return getConfiguredGlobalStartupParameters();
    }
    if (mode === 'custom') {
        return sanitizeStartupParameters(storedMetadata?.startupParameters);
    }
    return null;
}

export function getManagedInfobaseStartupParametersMode(
    context: vscode.ExtensionContext,
    infobasePath: string
): ManagedInfobaseStartupParametersMode {
    const storedMetadata = getStoredManagedInfobaseMetadata(context, infobasePath);
    return normalizeStartupParametersMode(
        storedMetadata?.startupParametersMode,
        storedMetadata?.startupParameters
    );
}

export function getManagedInfobasePreferredPlatformClientExePath(
    context: vscode.ExtensionContext,
    infobasePath: string
): string | null {
    const storedMetadata = getStoredManagedInfobaseMetadata(context, infobasePath);
    return normalizePreferredPlatformClientExePath(storedMetadata?.preferredPlatformClientExePath || null);
}

export async function getManagedInfobasePreferredPlatform(
    context: vscode.ExtensionContext,
    infobasePath: string
): Promise<ConfiguredOneCPlatform | null> {
    const configuredPlatforms = await ensureOneCPlatformsCatalogInitialized();
    if (configuredPlatforms.length === 0) {
        return null;
    }

    const preferredClientPath = getManagedInfobasePreferredPlatformClientExePath(context, infobasePath);
    return resolveConfiguredPlatformByClientPath(configuredPlatforms, preferredClientPath)
        || configuredPlatforms[0]
        || null;
}

export function getManagedInfobaseStartupParameterArgs(
    context: vscode.ExtensionContext,
    infobasePath: string,
    options?: { allowDialogSuppression?: boolean }
): string[] {
    const startupArgs = splitCommandLineArguments(getManagedInfobaseStartupParameters(context, infobasePath));
    return options?.allowDialogSuppression === false
        ? stripDialogSuppressionArgs(startupArgs)
        : startupArgs;
}

export async function setManagedInfobasePreferredPlatformClientExePath(
    context: vscode.ExtensionContext,
    infobasePath: string,
    clientExePath: string | null
): Promise<void> {
    await updateManagedInfobaseMetadata(context, infobasePath, {
        preferredPlatformClientExePath: clientExePath
            ? await resolvePreferredPlatformMetadataPatchValue(clientExePath)
            : null
    });
}

async function removeManagedInfobaseMetadata(
    context: vscode.ExtensionContext,
    infobasePath: string
): Promise<void> {
    const metadataMap = getStoredMetadataMap(context);
    const metadataKey = normalizePathForCompare(infobasePath);
    if (!(metadataKey in metadataMap)) {
        return;
    }

    delete metadataMap[metadataKey];
    await saveStoredMetadataMap(context, metadataMap);
}

function mergeMetadataEntries(
    currentEntry: StoredManagedInfobaseMetadata | null,
    nextEntry: StoredManagedInfobaseMetadata
): StoredManagedInfobaseMetadata {
    const mergedEntry: StoredManagedInfobaseMetadata = {
        ...(currentEntry || {}),
        ...nextEntry
    };

    mergedEntry.roles = mergeRoles(currentEntry?.roles, nextEntry.roles || []);
    mergedEntry.lastLaunchAt = keepLatestTimestamp(currentEntry?.lastLaunchAt || null, nextEntry.lastLaunchAt || null) || undefined;
    mergedEntry.lastSnapshotAt = keepLatestTimestamp(currentEntry?.lastSnapshotAt || null, nextEntry.lastSnapshotAt || null) || undefined;
    mergedEntry.lastRunLogAt = keepLatestTimestamp(currentEntry?.lastRunLogAt || null, nextEntry.lastRunLogAt || null) || undefined;
    mergedEntry.startupParametersMode = normalizeStartupParametersMode(
        nextEntry.startupParametersMode || currentEntry?.startupParametersMode || null,
        nextEntry.startupParameters || currentEntry?.startupParameters || null
    );
    mergedEntry.startupParameters = sanitizeStartupParameters(nextEntry.startupParameters)
        || sanitizeStartupParameters(currentEntry?.startupParameters)
        || undefined;
    mergedEntry.preferredPlatformClientExePath = normalizePreferredPlatformClientExePath(
        nextEntry.preferredPlatformClientExePath
            || currentEntry?.preferredPlatformClientExePath
            || null
    ) || undefined;
    return mergedEntry;
}

async function moveManagedInfobaseReferences(
    context: vscode.ExtensionContext,
    currentInfobasePath: string,
    nextInfobasePath: string
): Promise<void> {
    const resolvedCurrentPath = normalizeInfobaseReferenceValue(currentInfobasePath);
    const resolvedNextPath = normalizeInfobaseReferenceValue(nextInfobasePath);
    const currentKey = normalizePathForCompare(resolvedCurrentPath);
    const nextKey = normalizePathForCompare(resolvedNextPath);
    if (currentKey === nextKey) {
        return;
    }

    const metadataMap = getStoredMetadataMap(context);
    const currentMetadata = metadataMap[currentKey] || null;
    const nextMetadata = metadataMap[nextKey] || null;
    if (currentMetadata) {
        delete metadataMap[currentKey];
        metadataMap[nextKey] = mergeMetadataEntries(nextMetadata, {
            ...currentMetadata,
            infobasePath: resolvedNextPath
        });
        await saveStoredMetadataMap(context, metadataMap);
    }

    const manualEntries = getStoredManualEntries(context);
    let manualEntriesChanged = false;
    const nextManualEntries = manualEntries.map(entry => {
        if (normalizePathForCompare(entry.infobasePath) !== currentKey) {
            return entry;
        }

        manualEntriesChanged = true;
        return {
            ...entry,
            infobasePath: resolvedNextPath
        };
    });
    if (manualEntriesChanged) {
        await saveStoredManualEntries(context, nextManualEntries);
    }

    await restoreConnections(context, [resolvedNextPath]);
    const order = context.workspaceState.get<string[]>(INFOBASE_MANAGER_MANUAL_ORDER_KEY, []);
    if (order.includes(currentKey)) {
        await context.workspaceState.update(INFOBASE_MANAGER_MANUAL_ORDER_KEY,
            [...new Set(order.map(key => key === currentKey ? nextKey : key))]);
    }

    const customInfobaseMap = getRunVanessaCustomInfobaseMap(context);
    let customInfobaseMapChanged = false;
    for (const [scenarioName, configuredPath] of Object.entries(customInfobaseMap)) {
        if (normalizePathForCompare(configuredPath) !== currentKey) {
            continue;
        }

        customInfobaseMap[scenarioName] = resolvedNextPath;
        customInfobaseMapChanged = true;
    }
    if (customInfobaseMapChanged) {
        await saveRunVanessaCustomInfobaseMap(context, customInfobaseMap);
    }

    const cachedAuthentication = INFOBASE_AUTH_CACHE.get(currentKey);
    if (cachedAuthentication) {
        INFOBASE_AUTH_CACHE.set(nextKey, cachedAuthentication);
        INFOBASE_AUTH_CACHE.delete(currentKey);
    }
}

async function purgeManagedInfobaseReferences(
    context: vscode.ExtensionContext,
    infobasePath: string
): Promise<void> {
    await removeManagedInfobaseMetadata(context, infobasePath);
    await forgetManualInfobase(context, infobasePath);

    const customInfobaseMap = getRunVanessaCustomInfobaseMap(context);
    let customInfobaseMapChanged = false;
    const normalizedTargetPath = normalizePathForCompare(infobasePath);
    for (const [scenarioName, configuredPath] of Object.entries(customInfobaseMap)) {
        if (normalizePathForCompare(configuredPath) !== normalizedTargetPath) {
            continue;
        }

        delete customInfobaseMap[scenarioName];
        customInfobaseMapChanged = true;
    }
    if (customInfobaseMapChanged) {
        await saveRunVanessaCustomInfobaseMap(context, customInfobaseMap);
    }

    INFOBASE_AUTH_CACHE.delete(normalizedTargetPath);
}

function getRunVanessaCustomInfobaseMap(context: vscode.ExtensionContext): Record<string, string> {
    const raw = context.workspaceState.get<unknown>(RUN_VANESSA_CUSTOM_INFOBASE_KEY);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return {}; }
    const stored = raw as Record<string, unknown>;
    const paths = stored.version === 2 ? stored.byKey : stored;
    if (!paths || typeof paths !== 'object' || Array.isArray(paths)) { return {}; }
    return Object.fromEntries(Object.entries(paths).filter(([key, value]) => key.trim() && typeof value === 'string' && value.trim()));
}

function mergeRoles(
    existingRoles: ManagedInfobaseRole[] | undefined,
    additionalRoles: readonly ManagedInfobaseRole[]
): ManagedInfobaseRole[] {
    const roleSet = new Set<ManagedInfobaseRole>(existingRoles || []);
    for (const role of additionalRoles) {
        roleSet.add(role);
    }

    const order: ManagedInfobaseRole[] = ['startup', 'vanessa', 'formExplorer', 'snapshot'];
    return order.filter(role => roleSet.has(role));
}

const excludedKey = 'infobaseManager.excludedFromKot';

// Keep only a fingerprint of each excluded connection, never a copy of the launcher list.
function exclusionId(value: string): string {
    return createHash('sha256').update(normalizePathForCompare(value)).digest('hex');
}

function exclusions(context: vscode.ExtensionContext): Set<string> {
    const stored = context.workspaceState.get<string[]>(excludedKey, []);
    return new Set(Array.isArray(stored) ? stored : []);
}

async function restoreConnections(context: vscode.ExtensionContext, paths: readonly string[]): Promise<void> {
    const excluded = exclusions(context);
    const before = excluded.size;
    if (!before) { return; }
    for (const value of paths) { excluded.delete(exclusionId(value)); }
    if (before !== excluded.size) { await context.workspaceState.update(excludedKey, [...excluded]); }
}

export async function rememberManualInfobase(
    context: vscode.ExtensionContext,
    infobasePath: string,
    displayName?: string | null
): Promise<void> {
    await rememberInfobases(context, [{ infobasePath, displayName }]);
}

async function rememberInfobases(
    context: vscode.ExtensionContext,
    selected: readonly { infobasePath: string; displayName?: string | null }[],
    fromLauncher = false
): Promise<number> {
    if (!selected.length) { return 0; }
    const entries = new Map(getStoredManualEntries(context).map(entry => [normalizePathForCompare(entry.infobasePath), entry]));
    const metadata = getStoredMetadataMap(context);
    let changed = false;
    let added = 0;
    for (const item of selected) {
        if (!item.infobasePath.trim()) { continue; }
        const infobasePath = normalizeInfobaseReferenceValue(item.infobasePath);
        const key = normalizePathForCompare(infobasePath);
        if (metadata[key]?.hidden) {
            metadata[key] = { ...metadata[key], hidden: false };
            changed = true;
        }
        if (fromLauncher && entries.has(key)) { continue; }
        const displayName = item.displayName ? sanitizeDisplayName(item.displayName) : entries.get(key)?.displayName;
        if (!entries.has(key)) { added += 1; }
        entries.set(key, { infobasePath, displayName, imported: fromLauncher || entries.get(key)?.imported,
            addedAt: entries.get(key)?.addedAt ?? new Date().toISOString() });
    }
    await saveStoredManualEntries(context, [...entries.values()]);
    await restoreConnections(context, selected.map(item => item.infobasePath));
    if (changed) { await saveStoredMetadataMap(context, metadata); }
    return added;
}

async function updateManualInfobaseDisplayNameIfPresent(
    context: vscode.ExtensionContext,
    infobasePath: string,
    displayName?: string | null
): Promise<void> {
    const normalizedPath = normalizeInfobaseReferenceValue(infobasePath.trim());
    const manualEntries = getStoredManualEntries(context);
    const normalizedKey = normalizePathForCompare(normalizedPath);
    const existingEntryIndex = manualEntries.findIndex(entry =>
        normalizePathForCompare(entry.infobasePath) === normalizedKey
    );
    if (existingEntryIndex < 0) {
        return;
    }

    manualEntries[existingEntryIndex] = {
        ...manualEntries[existingEntryIndex],
        displayName: isTruthyText(displayName) ? sanitizeDisplayName(displayName) : undefined
    };
    await saveStoredManualEntries(context, manualEntries);
}

export async function forgetManualInfobase(
    context: vscode.ExtensionContext,
    infobasePath: string
): Promise<void> {
    const normalizedKey = normalizePathForCompare(infobasePath);
    const manualEntries = getStoredManualEntries(context)
        .filter(entry => normalizePathForCompare(entry.infobasePath) !== normalizedKey);
    await saveStoredManualEntries(context, manualEntries);
}

export async function removePersonalInfobaseInteractive(context: vscode.ExtensionContext, record: ManagedInfobaseRecord): Promise<void> {
    await runInfobaseBatch(context, [record], 'forget', await getTranslator(context.extensionUri));
}

export async function forgetManagedInfobase(
    context: vscode.ExtensionContext,
    infobasePath: string
): Promise<void> {
    await removeInfobasesFromKot(context, [{ infobasePath }]);
}

export async function updateManagedInfobaseMetadata(
    context: vscode.ExtensionContext,
    infobasePath: string,
    patch: ManagedInfobaseMetadataPatch
): Promise<void> {
    const trimmedPath = infobasePath.trim();
    if (!trimmedPath) {
        return;
    }

    const resolvedPath = normalizeInfobaseReferenceValue(trimmedPath);
    const metadataMap = getStoredMetadataMap(context);
    const metadataKey = normalizePathForCompare(resolvedPath);
    const currentEntry = metadataMap[metadataKey] || { infobasePath: resolvedPath };
    const nextEntry: StoredManagedInfobaseMetadata = {
        ...currentEntry,
        infobasePath: resolvedPath
    };

    if (patch.displayName !== undefined) {
        if (isTruthyText(patch.displayName)) {
            nextEntry.displayName = sanitizeDisplayName(patch.displayName);
        } else {
            delete nextEntry.displayName;
        }
    }

    if (patch.lastLaunchAt !== undefined) {
        if (isTruthyText(patch.lastLaunchAt)) {
            nextEntry.lastLaunchAt = patch.lastLaunchAt;
        } else {
            delete nextEntry.lastLaunchAt;
        }
    }

    if (patch.lastLaunchKind !== undefined) {
        if (isTruthyText(patch.lastLaunchKind)) {
            nextEntry.lastLaunchKind = patch.lastLaunchKind;
        } else {
            delete nextEntry.lastLaunchKind;
        }
    }

    if (patch.lastSnapshotPath !== undefined) {
        if (isTruthyText(patch.lastSnapshotPath)) {
            nextEntry.lastSnapshotPath = path.resolve(patch.lastSnapshotPath);
        } else {
            delete nextEntry.lastSnapshotPath;
        }
    }

    if (patch.lastSnapshotAt !== undefined) {
        if (isTruthyText(patch.lastSnapshotAt)) {
            nextEntry.lastSnapshotAt = patch.lastSnapshotAt;
        } else {
            delete nextEntry.lastSnapshotAt;
        }
    }

    if (patch.lastRunLogPath !== undefined) {
        if (isTruthyText(patch.lastRunLogPath)) {
            nextEntry.lastRunLogPath = path.resolve(patch.lastRunLogPath);
        } else {
            delete nextEntry.lastRunLogPath;
        }
    }

    if (patch.lastRunLogAt !== undefined) {
        if (isTruthyText(patch.lastRunLogAt)) {
            nextEntry.lastRunLogAt = patch.lastRunLogAt;
        } else {
            delete nextEntry.lastRunLogAt;
        }
    }

    if (patch.startupParametersMode !== undefined) {
        if (patch.startupParametersMode) {
            nextEntry.startupParametersMode = patch.startupParametersMode;
        } else {
            delete nextEntry.startupParametersMode;
        }
    }

    if (patch.startupParameters !== undefined) {
        const normalizedStartupParameters = sanitizeStartupParameters(patch.startupParameters);
        if (normalizedStartupParameters) {
            nextEntry.startupParameters = normalizedStartupParameters;
        } else {
            delete nextEntry.startupParameters;
        }
    }

    if (patch.preferredPlatformClientExePath !== undefined) {
        const normalizedPreferredPlatformPath = normalizePreferredPlatformClientExePath(
            patch.preferredPlatformClientExePath
        );
        if (normalizedPreferredPlatformPath) {
            nextEntry.preferredPlatformClientExePath = normalizedPreferredPlatformPath;
        } else {
            delete nextEntry.preferredPlatformClientExePath;
        }
    }

    nextEntry.startupParametersMode = normalizeStartupParametersMode(
        nextEntry.startupParametersMode,
        nextEntry.startupParameters
    );

    if (patch.addRoles && patch.addRoles.length > 0) {
        nextEntry.roles = mergeRoles(nextEntry.roles, patch.addRoles);
    }

    if (patch.stateHint !== undefined) {
        if (patch.stateHint) {
            nextEntry.stateHint = patch.stateHint;
        } else {
            delete nextEntry.stateHint;
        }
    }

    if (patch.hidden !== undefined) {
        if (typeof patch.hidden === 'boolean') {
            nextEntry.hidden = patch.hidden;
        } else {
            delete nextEntry.hidden;
        }
    }

    metadataMap[metadataKey] = nextEntry;
    await saveStoredMetadataMap(context, metadataMap);
}

export async function setManagedInfobaseHidden(
    context: vscode.ExtensionContext,
    infobasePath: string,
    hidden: boolean
): Promise<void> {
    await updateManagedInfobaseMetadata(context, infobasePath, { hidden });
}

export async function removeInfobasesFromKot(
    context: vscode.ExtensionContext, records: readonly Pick<ManagedInfobaseRecord, 'infobasePath'>[], deleted = false
): Promise<void> {
    const keys = new Set(records.map(record => normalizePathForCompare(record.infobasePath)));
    const personal = getStoredManualEntries(context);
    const entries = personal.filter(entry => !keys.has(normalizePathForCompare(entry.infobasePath)));
    if (!deleted && launcherEnabled()) {
        const excluded = exclusions(context);
        for (const key of keys) { excluded.add(exclusionId(key)); }
        if (excluded.size) { await context.workspaceState.update(excludedKey, [...excluded]); }
    }
    const order = context.workspaceState.get<string[]>(INFOBASE_MANAGER_MANUAL_ORDER_KEY, []);
    await saveStoredManualEntries(context, entries);
    await context.workspaceState.update(INFOBASE_MANAGER_MANUAL_ORDER_KEY, order.filter(key => !keys.has(key)));
    const metadata = getStoredMetadataMap(context);
    for (const key of keys) {
        INFOBASE_AUTH_CACHE.delete(key);
        delete metadata[key];
    }
    await saveStoredMetadataMap(context, metadata);
    if (deleted) {
        await saveRunVanessaCustomInfobaseMap(context, Object.fromEntries(Object.entries(getRunVanessaCustomInfobaseMap(context))
            .filter(([, value]) => !keys.has(normalizePathForCompare(value)))));
    }
}

export async function clearPreviousInfobaseData(context: vscode.ExtensionContext, t: Translator): Promise<void> {
    const clear = t('Clear history');
    if (await vscode.window.showWarningMessage(t('Clear old infobase data for this workspace?'), {
        modal: true, detail: t('Clear history and launch keys outside the personal list. Keep exclusions, personal entries, project profiles and files.')
    }, clear) !== clear) { return; }
    const keep = new Set(getStoredManualEntries(context).map(entry => normalizePathForCompare(entry.infobasePath)));
    const metadata = Object.entries(getStoredMetadataMap(context)).filter(([key]) => keep.has(key));
    await saveStoredMetadataMap(context, Object.fromEntries(metadata));
    const order = context.workspaceState.get<string[]>(INFOBASE_MANAGER_MANUAL_ORDER_KEY, []);
    await context.workspaceState.update(INFOBASE_MANAGER_MANUAL_ORDER_KEY, order.filter(key => keep.has(key)));
    INFOBASE_AUTH_CACHE.clear();
}

export async function restoreExcludedInfobases(context: vscode.ExtensionContext, t: Translator): Promise<void> {
    if (hasKotInteraction() || !launcherEnabled()) { return; }
    const excluded = exclusions(context);
    if (!excluded.size) { void vscode.window.showInformationMessage(t('No excluded launcher entries.')); return; }
    const entries = await pickLauncherEntries(t, { personal: new Set(), restore: value => excluded.has(exclusionId(value)) });
    await restoreConnections(context, entries.map(entry => entry.infobasePath));
}

export async function createOrAddInfobaseInteractive(context: vscode.ExtensionContext): Promise<string | undefined> {
    const t = await getTranslator(context.extensionUri);
    const choices = [
        { label: t('Create infobase'), action: 'create' },
        { label: t('Add file infobase'), action: 'file' },
        { label: t('Add server infobase'), action: 'server' }
    ];
    if (!hasKotInteraction() && launcherAvailable()) {
        choices.push({ label: t('Choose from the 1C launcher list…'), action: 'import' });
    }
    const choice = await kotUi.showQuickPick(choices, { title: t('Add infobase') });
    if (choice?.action === 'import') {
        const personal = new Set(getStoredManualEntries(context).map(entry => normalizePathForCompare(entry.infobasePath)));
        const entries = await pickLauncherEntries(t, { personal });
        await rememberInfobases(context, entries.map(entry => ({ infobasePath: entry.infobasePath, displayName: entry.name })), true);
        return entries[0]?.infobasePath;
    }
    if (!choice) { return; }
    if (choice.action === 'create') {
        const target = await createInfobaseInteractive(context);
        if (target) { await updateManagedInfobaseMetadata(context, target, { hidden: false }); }
        return target ?? undefined;
    }
    return addExistingInfobaseInteractive(context, choice.action === 'server');
}

export async function addExistingInfobaseInteractive(context: vscode.ExtensionContext, server?: boolean): Promise<string | undefined> {
    const t = await getTranslator(context.extensionUri);
    const type = server !== undefined ? { server } : await kotUi.showQuickPick([{ label: t('File infobase'), server: false }, { label: t('Server infobase'), server: true }],
        { title: t('Add existing infobase') });
    if (!type) { return; }
    let target: string | undefined;
    if (type.server) {
        const validateInput = (value: string) => !value.trim() || /[;="\p{Cc}]/u.test(value) ? t('Enter a valid infobase connection field.') : undefined;
        const server = await kotUi.showInputBox({ title: t('1C server address'), ignoreFocusOut: true, validateInput });
        if (!server) { return; }
        const ref = await kotUi.showInputBox({ title: t('Infobase name on server'), ignoreFocusOut: true, validateInput });
        if (!ref) { return; }
        target = buildServerInfobaseConnectionArgument(server, ref, { trailingSemicolon: true });
    } else {
        target = (await kotUi.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
            title: t('Choose infobase folder'), openLabel: t('Use this folder') }))?.[0]?.fsPath;
    }
    if (target) {
        await rememberManualInfobase(context, target, null);
        await updateManagedInfobaseMetadata(context, target, { hidden: false });
    }
    return target;
}

async function collectSnapshotObservations(): Promise<SnapshotObservation[]> {
    const configuredSnapshotPath = getFormExplorerSnapshotPath();
    if (!configuredSnapshotPath) {
        return [];
    }

    const normalizedConfiguredPath = path.resolve(configuredSnapshotPath);
    const candidatePaths = new Set<string>([normalizedConfiguredPath]);
    const configuredDirectory = path.dirname(normalizedConfiguredPath);
    const configuredFileName = path.basename(normalizedConfiguredPath);
    const configuredPrefix = `${configuredFileName}.`;

    try {
        const directoryEntries = await fs.promises.readdir(configuredDirectory, { withFileTypes: true });
        for (const entry of directoryEntries) {
            if (!entry.isFile()) {
                continue;
            }

            if (entry.name !== configuredFileName && !entry.name.startsWith(configuredPrefix)) {
                continue;
            }

            candidatePaths.add(path.join(configuredDirectory, entry.name));
        }
    } catch {
        // Ignore missing snapshot directory and only use explicit configured path.
    }

    const observations: SnapshotObservation[] = [];
    for (const candidatePath of candidatePaths) {
        try {
            const [rawText, stat] = await Promise.all([
                readUtf8File(candidatePath),
                fs.promises.stat(candidatePath)
            ]);
            const parsedSnapshot = parseFormExplorerSnapshotText(rawText);
            const snapshotSourceInfobase = typeof parsedSnapshot.source?.infobase === 'string'
                ? parsedSnapshot.source.infobase.trim()
                : '';
            if (!snapshotSourceInfobase) {
                continue;
            }

            observations.push({
                infobasePath: normalizeInfobaseReferenceValue(snapshotSourceInfobase),
                displayName: typeof parsedSnapshot.source?.infobaseName === 'string' && parsedSnapshot.source.infobaseName.trim()
                    ? parsedSnapshot.source.infobaseName.trim()
                    : null,
                snapshotPath: path.resolve(candidatePath),
                snapshotAt: stat.mtime.toISOString()
            });
        } catch {
            // Ignore unreadable or invalid snapshots.
        }
    }

    return observations;
}

function getVanessaRuntimeDirectory(): string | null {
    const workspaceRootPath = getWorkspaceRootPath();
    const configuredPath = (
        workspaceSettings.getConfiguration('kotTestToolkit.runVanessa').get<string>('runtimeDirectory')
        || '.vscode/kot-runtime/vanessa'
    ).trim();
    if (!configuredPath) {
        return null;
    }

    return resolveWorkspaceRelativePath(configuredPath, workspaceRootPath);
}

function getManagedInfobaseStateOrder(state: ManagedInfobaseState): number {
    const order: ManagedInfobaseState[] = ['ready', 'empty', 'dirty', 'missing'];
    const index = order.indexOf(state);
    return index >= 0 ? index : order.length;
}

function sortManagedInfobaseRoles(roles: Iterable<ManagedInfobaseRole>): ManagedInfobaseRole[] {
    const order: ManagedInfobaseRole[] = ['startup', 'vanessa', 'formExplorer', 'snapshot'];
    const roleSet = new Set<ManagedInfobaseRole>(roles);
    return order.filter(role => roleSet.has(role));
}

function sortManagedInfobaseSources(sources: Iterable<ManagedInfobaseSource>): ManagedInfobaseSource[] {
    const order: ManagedInfobaseSource[] = ['launcher', 'runtime', 'manual', 'imported', 'snapshot', 'workspaceState', 'profile'];
    const sourceSet = new Set<ManagedInfobaseSource>(sources);
    return order.filter(source => sourceSet.has(source));
}

function shouldHideManagedInfobaseByDefault(
    roles: ReadonlySet<ManagedInfobaseRole>,
    sources: ReadonlySet<ManagedInfobaseSource>
): boolean {
    if (roles.has('startup')) {
        return true;
    }

    if (!sources.has('runtime')) {
        return false;
    }

    return !sources.has('launcher')
        && !sources.has('manual')
        && !sources.has('imported')
        && !sources.has('snapshot');
}

function getExistingDisplayNameHint(hints: Set<string>): string | null {
    for (const hint of hints) {
        const normalizedHint = sanitizeDisplayName(hint);
        if (normalizedHint) {
            return normalizedHint;
        }
    }
    return null;
}

async function buildManagedInfobaseLogTargets(
    infobaseKind: ManagedInfobaseKind,
    infobasePath: string,
    roles: ReadonlySet<ManagedInfobaseRole>,
    lastSnapshotPath: string | null,
    lastRunLogPath: string | null
): Promise<ManagedInfobaseLogTarget[]> {
    const result: ManagedInfobaseLogTarget[] = [];
    const seenTargets = new Set<string>();

    const addTarget = async (
        label: string,
        targetPath: string | null,
        kind: ManagedInfobaseLogKind,
        description: string
    ): Promise<void> => {
        if (!targetPath) {
            return;
        }

        const resolvedTargetPath = path.resolve(targetPath);
        const normalizedKey = `${kind}:${normalizePathForCompare(resolvedTargetPath)}`;
        if (seenTargets.has(normalizedKey)) {
            return;
        }

        seenTargets.add(normalizedKey);
        result.push({
            label,
            targetPath: resolvedTargetPath,
            kind,
            description,
            exists: await pathExists(resolvedTargetPath)
        });
    };

    await addTarget('Latest run log', lastRunLogPath, 'file', 'Latest Vanessa or manager operation log linked to this infobase.');
    await addTarget('Latest snapshot', lastSnapshotPath, 'file', 'Latest Form Explorer snapshot linked to this infobase.');

    const startupPaths = getSharedStartupInfobasePaths();
    if (infobaseKind === 'file'
        && startupPaths
        && normalizePathForCompare(startupPaths.infobaseDirectory) === normalizePathForCompare(infobasePath)) {
        await addTarget('Startup infobase logs', startupPaths.logsDirectory, 'directory', 'Shared startup infobase logs.');
    }

    const builderPaths = getFormExplorerBuilderPaths();
    if (infobaseKind === 'file'
        && builderPaths
        && normalizePathForCompare(builderPaths.builderInfobaseDirectory) === normalizePathForCompare(infobasePath)) {
        await addTarget('Form Explorer build logs', builderPaths.logsDirectory, 'directory', 'Form Explorer builder logs.');
    }

    if (roles.has('vanessa')) {
        const runtimeDirectory = getVanessaRuntimeDirectory();
        if (runtimeDirectory) {
            await addTarget(
                'Vanessa infobase setup logs',
                path.join(runtimeDirectory, 'infobase-setup-logs'),
                'directory',
                'Logs of create/restore/update operations for Vanessa target infobases.'
            );
            await addTarget(
                'Vanessa runtime directory',
                runtimeDirectory,
                'directory',
                'Vanessa runtime directory with run logs and auxiliary files.'
            );
        }
    }

    return result;
}

export async function importLauncherRows(context: vscode.ExtensionContext, records: readonly ManagedInfobaseRecord[]): Promise<number> {
    if (!launcherAvailable() || hasKotInteraction()) { return 0; }
    return rememberInfobases(context, records.filter(record => record.launcherRegistered), true);
}

export async function unpinLauncherRows(context: vscode.ExtensionContext, records: readonly ManagedInfobaseRecord[]): Promise<number> {
    if (!launcherEnabled() || hasKotInteraction()) { return 0; }
    const keys = new Set(records.filter(record => record.launcherRegistered).map(record => normalizePathForCompare(record.infobasePath)));
    if (!keys.size) { return 0; }
    const personal = getStoredManualEntries(context);
    const next = personal.filter(entry => !keys.has(normalizePathForCompare(entry.infobasePath)));
    const removed = personal.length - next.length;
    if (removed > 0) { await saveStoredManualEntries(context, next); }
    return removed;
}

export async function collectManagedInfobases(
    context: vscode.ExtensionContext,
    activeProfileInfobasePath?: string | null,
    source?: 'ui' | 'picker' | 'agent'
): Promise<ManagedInfobaseRecord[]> {
    const metadataMap = getStoredMetadataMap(context);
    const manualEntries = getStoredManualEntries(context);
    const include = source !== undefined && launcherVisibleIn(source);
    const excluded = exclusions(context);
    const launcherEntries = include ? (await discoverLauncherInfobases()).filter(entry =>
        !excluded.size || !excluded.has(exclusionId(entry.infobasePath))) : [];
    const personal = new Set(manualEntries.map(entry => normalizePathForCompare(entry.infobasePath)));
    const members = new Set(personal);
    if (include) {
        for (const entry of launcherEntries) { members.add(normalizePathForCompare(entry.infobasePath)); }
    }
    if (!members.size) { return []; }
    const snapshotObservations = await collectSnapshotObservations();
    const records = new Map<string, MutableManagedInfobaseRecord>();

    const observeInfobase = (infobasePath: string, options?: {
        displayNameHint?: string | null;
        launcherName?: string | null;
        launcherRegistered?: boolean;
        addRoles?: ManagedInfobaseRole[];
        addSources?: ManagedInfobaseSource[];
        lastLaunchAt?: string | null;
        lastLaunchKind?: string | null;
        lastSnapshotPath?: string | null;
        lastSnapshotAt?: string | null;
        lastRunLogPath?: string | null;
        lastRunLogAt?: string | null;
        startupParametersMode?: ManagedInfobaseStartupParametersMode | null;
        startupParameters?: string | null;
        preferredPlatformClientExePath?: string | null;
        stateHint?: ManagedInfobaseStateHint | null;
        hidden?: boolean | null;
    }): void => {
        const trimmedPath = infobasePath.trim();
        if (!trimmedPath) {
            return;
        }

        const normalizedReference = normalizeInfobaseReferenceValue(trimmedPath);
        const recordKey = normalizePathForCompare(normalizedReference);
        // Other sources may annotate a listed base but cannot put it back after removal.
        if (!members.has(recordKey)) { return; }
        let record = records.get(recordKey);
        if (!record) {
            record = {
                id: recordKey,
                infobaseKind: getInfobaseKind(normalizedReference),
                infobasePath: normalizedReference,
                locationLabel: getInfobaseLocationLabel(normalizedReference),
                launcherName: null,
                launcherRegistered: false,
                displayNameHints: new Set<string>(),
                roles: new Set<ManagedInfobaseRole>(),
                sources: new Set<ManagedInfobaseSource>(),
                lastLaunchAt: null,
                lastLaunchKind: null,
                lastSnapshotPath: null,
                lastSnapshotAt: null,
                lastRunLogPath: null,
                lastRunLogAt: null,
                startupParametersMode: 'none',
                startupParameters: null,
                preferredPlatformClientExePath: null,
                stateHint: null,
                hiddenOverride: null
            };
            records.set(recordKey, record);
        }

        if (isTruthyText(options?.displayNameHint)) {
            record.displayNameHints.add(sanitizeDisplayName(options.displayNameHint));
        }

        if (isTruthyText(options?.launcherName)) {
            record.launcherName = sanitizeDisplayName(options.launcherName);
        }

        if (options?.launcherRegistered) {
            record.launcherRegistered = true;
        }

        for (const role of options?.addRoles || []) {
            record.roles.add(role);
        }

        for (const source of options?.addSources || []) {
            record.sources.add(source);
        }

        if (options?.lastLaunchAt) {
            const shouldReplaceLastLaunch = !record.lastLaunchAt || compareTimestampIso(record.lastLaunchAt, options.lastLaunchAt) < 0;
            if (shouldReplaceLastLaunch) {
                record.lastLaunchAt = options.lastLaunchAt;
                record.lastLaunchKind = options.lastLaunchKind || record.lastLaunchKind;
            }
        }

        if (options?.lastSnapshotAt) {
            const shouldReplaceSnapshot = !record.lastSnapshotAt || compareTimestampIso(record.lastSnapshotAt, options.lastSnapshotAt) < 0;
            if (shouldReplaceSnapshot) {
                record.lastSnapshotAt = options.lastSnapshotAt;
                record.lastSnapshotPath = options.lastSnapshotPath ? path.resolve(options.lastSnapshotPath) : record.lastSnapshotPath;
            }
        }

        if (options?.lastRunLogAt) {
            const shouldReplaceRunLog = !record.lastRunLogAt || compareTimestampIso(record.lastRunLogAt, options.lastRunLogAt) < 0;
            if (shouldReplaceRunLog) {
                record.lastRunLogAt = options.lastRunLogAt;
                record.lastRunLogPath = options.lastRunLogPath ? path.resolve(options.lastRunLogPath) : record.lastRunLogPath;
            }
        }

        if (options?.startupParameters) {
            record.startupParameters = sanitizeStartupParameters(options.startupParameters) || record.startupParameters;
        }

        if (options?.startupParametersMode) {
            record.startupParametersMode = normalizeStartupParametersMode(
                options.startupParametersMode,
                options.startupParameters || record.startupParameters
            );
        }

        if (options?.preferredPlatformClientExePath !== undefined) {
            record.preferredPlatformClientExePath = normalizePreferredPlatformClientExePath(
                options.preferredPlatformClientExePath
            );
        }

        if (options?.stateHint) {
            record.stateHint = options.stateHint;
        }

        if (options?.hidden !== undefined) {
            record.hiddenOverride = typeof options.hidden === 'boolean'
                ? options.hidden
                : null;
        }
    };

    for (const manualEntry of manualEntries) {
        observeInfobase(manualEntry.infobasePath, {
            displayNameHint: manualEntry.displayName || getInfobaseDisplayNameFallback(manualEntry.infobasePath),
            addSources: [manualEntry.imported ? 'imported' : 'manual']
        });
    }

    if (isTruthyText(activeProfileInfobasePath)) {
        observeInfobase(activeProfileInfobasePath, {
            displayNameHint: getInfobaseDisplayNameFallback(activeProfileInfobasePath),
            addSources: ['profile']
        });
    }

    for (const launcherEntry of launcherEntries) {
        observeInfobase(launcherEntry.infobasePath, {
            displayNameHint: launcherEntry.name,
            launcherName: launcherEntry.name,
            launcherRegistered: true,
            addSources: ['launcher']
        });
    }

    const startupPaths = getSharedStartupInfobasePaths();
    if (startupPaths) {
        observeInfobase(startupPaths.infobaseDirectory, {
            displayNameHint: 'Shared startup infobase',
            addSources: ['runtime'],
            addRoles: ['startup']
        });
    }

    const builderPaths = getFormExplorerBuilderPaths();
    if (builderPaths) {
        observeInfobase(builderPaths.builderInfobaseDirectory, {
            displayNameHint: 'Form Explorer builder infobase',
            addSources: ['runtime'],
            addRoles: ['formExplorer']
        });
    }

    const vanessaRuntimeDirectory = getVanessaRuntimeDirectory();
    if (vanessaRuntimeDirectory) {
        const folder = normalizePathForCompare(path.join(vanessaRuntimeDirectory, 'infobases'));
        for (const record of records.values()) {
            const file = getFileInfobaseDirectory(record.infobasePath);
            if (file && normalizePathForCompare(path.dirname(file)) === folder) {
                record.sources.add('runtime');
                record.roles.add('vanessa');
            }
        }
    }

    for (const configuredInfobasePath of Object.values(getRunVanessaCustomInfobaseMap(context))) {
        if (!isTruthyText(configuredInfobasePath)) {
            continue;
        }

        observeInfobase(configuredInfobasePath, {
            displayNameHint: getInfobaseDisplayNameFallback(configuredInfobasePath),
            addSources: ['workspaceState'],
            addRoles: ['vanessa']
        });
    }

    for (const snapshotObservation of snapshotObservations) {
        observeInfobase(snapshotObservation.infobasePath, {
            displayNameHint: snapshotObservation.displayName,
            addSources: ['snapshot'],
            addRoles: ['snapshot', 'formExplorer'],
            lastSnapshotPath: snapshotObservation.snapshotPath,
            lastSnapshotAt: snapshotObservation.snapshotAt
        });
    }

    for (const metadata of Object.values(metadataMap)) {
        if (!isTruthyText(metadata?.infobasePath)) {
            continue;
        }

        observeInfobase(metadata.infobasePath, {
            displayNameHint: metadata.displayName,
            addSources: ['workspaceState'],
            addRoles: metadata.roles || [],
            lastLaunchAt: metadata.lastLaunchAt || null,
            lastLaunchKind: metadata.lastLaunchKind || null,
            lastSnapshotPath: metadata.lastSnapshotPath || null,
            lastSnapshotAt: metadata.lastSnapshotAt || null,
            lastRunLogPath: metadata.lastRunLogPath || null,
            lastRunLogAt: metadata.lastRunLogAt || null,
            startupParametersMode: normalizeStartupParametersMode(
                metadata.startupParametersMode || null,
                metadata.startupParameters || null
            ),
            startupParameters: metadata.startupParameters || null,
            preferredPlatformClientExePath: metadata.preferredPlatformClientExePath || null,
            stateHint: metadata.stateHint || null,
            hidden: typeof metadata.hidden === 'boolean' ? metadata.hidden : null
        });
    }

    const finalizedRecords: ManagedInfobaseRecord[] = [];
    for (const record of records.values()) {
        if (include && !launcherVisibleIn(source)) { return collectManagedInfobases(context, activeProfileInfobasePath, source); }
        const fileInfobasePath = getFileInfobaseDirectory(record.infobasePath);
        const exists = fileInfobasePath
            ? await directoryExists(fileInfobasePath)
            : true;
        const markerExists = fileInfobasePath
            ? exists && await pathExists(path.join(fileInfobasePath, INFOBASE_MARKER_FILE_NAME))
            : false;
        let state: ManagedInfobaseState;
        if (record.infobaseKind !== 'file') {
            state = record.stateHint || 'ready';
        } else if (!exists) {
            state = 'missing';
        } else if (markerExists) {
            state = record.stateHint || 'ready';
        } else {
            state = (await getDirectoryEntryCount(fileInfobasePath!)) === 0 ? 'empty' : 'dirty';
        }

        const localName = !personal.has(record.id) && metadataMap[record.id]?.displayName;
        const displayName = (localName && sanitizeDisplayName(localName)) || getExistingDisplayNameHint(record.displayNameHints)
            || record.locationLabel
            || record.infobasePath;
        const roles = sortManagedInfobaseRoles(record.roles);
        const logTargets = await buildManagedInfobaseLogTargets(
            record.infobaseKind,
            record.infobasePath,
            record.roles,
            record.lastSnapshotPath,
            record.lastRunLogPath
        );

        finalizedRecords.push({
            id: record.id,
            infobaseKind: record.infobaseKind,
            infobasePath: record.infobasePath,
            locationLabel: record.locationLabel,
            displayName,
            launcherName: record.launcherName,
            launcherRegistered: record.launcherRegistered,
            exists,
            markerExists,
            state,
            roles,
            sources: sortManagedInfobaseSources(record.sources),
            lastLaunchAt: record.lastLaunchAt,
            lastLaunchKind: record.lastLaunchKind,
            lastSnapshotPath: record.lastSnapshotPath,
            lastSnapshotAt: record.lastSnapshotAt,
            lastRunLogPath: record.lastRunLogPath,
            lastRunLogAt: record.lastRunLogAt,
            startupParametersMode: record.startupParametersMode,
            startupParameters: record.startupParameters,
            preferredPlatformClientExePath: record.preferredPlatformClientExePath,
            logTargets,
            hidden: record.hiddenOverride ?? shouldHideManagedInfobaseByDefault(record.roles, record.sources)
        });
    }

    finalizedRecords.sort((left, right) => {
        const lastActivityLeft = keepLatestTimestamp(
            keepLatestTimestamp(left.lastLaunchAt, left.lastSnapshotAt),
            left.lastRunLogAt
        );
        const lastActivityRight = keepLatestTimestamp(
            keepLatestTimestamp(right.lastLaunchAt, right.lastSnapshotAt),
            right.lastRunLogAt
        );
        const byActivity = compareTimestampIso(lastActivityRight, lastActivityLeft);
        if (byActivity !== 0) {
            return byActivity;
        }

        const byState = getManagedInfobaseStateOrder(left.state) - getManagedInfobaseStateOrder(right.state);
        if (byState !== 0) {
            return byState;
        }

        const byName = left.displayName.localeCompare(right.displayName, undefined, { sensitivity: 'base' });
        if (byName !== 0) {
            return byName;
        }

        return left.infobasePath.localeCompare(right.infobasePath, undefined, { sensitivity: 'base' });
    });

    if (include && !launcherVisibleIn(source)) { return collectManagedInfobases(context, activeProfileInfobasePath, source); }
    return finalizedRecords;
}

export function validateNewInfobasePath(t: Translator, targetPath: string): string | null {
    const trimmedPath = targetPath.trim();
    if (!trimmedPath) {
        return t('Infobase path cannot be empty.');
    }

    if (!isHostAccessibleFileInfobasePath(trimmedPath)) {
        return null;
    }

    const resolvedPath = path.resolve(trimmedPath);
    const parentDirectory = path.dirname(resolvedPath);
    if (!fs.existsSync(parentDirectory)) {
        return t('Parent directory does not exist: {0}', parentDirectory);
    }

    if (fs.existsSync(resolvedPath)) {
        const stat = fs.statSync(resolvedPath);
        if (!stat.isDirectory()) {
            return t('Target infobase path must be a directory: {0}', resolvedPath);
        }
        if (fs.existsSync(path.join(resolvedPath, INFOBASE_MARKER_FILE_NAME))) {
            return t('Infobase already exists at path: {0}', resolvedPath);
        }
        if (fs.readdirSync(resolvedPath).length > 0) {
            return t('Directory for new infobase must be empty: {0}', resolvedPath);
        }
    }

    return null;
}

export async function promptNewInfobaseTarget(
    context: vscode.ExtensionContext,
    t: Translator,
    options?: {
        defaultName?: string;
        defaultDirectoryPath?: string | null;
        chooseFolderTitle?: string;
        launcherNameTitle?: string;
    }
): Promise<PromptNewInfobaseTargetResult | null> {
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const dialogPathCandidates = [
        options?.defaultDirectoryPath || '',
        workspaceRootPath
    ].filter(Boolean);
    const initialDirectory = dialogPathCandidates.find(candidate => {
        if (!candidate) {
            return false;
        }
        try {
            return fs.existsSync(candidate) && fs.statSync(candidate).isDirectory();
        } catch {
            return false;
        }
    }) || workspaceRootPath;

    const chooseAnotherFolderLabel = t('Choose another folder');
    let currentDefaultUri = vscode.Uri.file(initialDirectory);

    while (true) {
        const pickedFolder = await kotUi.showOpenDialog({
            canSelectFiles: false,
            canSelectFolders: true,
            canSelectMany: false,
            title: options?.chooseFolderTitle || t('Choose folder for new infobase'),
            openLabel: t('Use this folder'),
            defaultUri: currentDefaultUri
        });
        if (!pickedFolder || pickedFolder.length === 0) {
            return null;
        }

        const selectedInfobasePath = path.resolve(pickedFolder[0].fsPath);
        const validationError = validateNewInfobasePath(t, selectedInfobasePath);
        if (!validationError) {
            const launcherName = await kotUi.showInputBox({
                title: launcherAvailable() && launcherSettings().registration === 'always' ? options?.launcherNameTitle || t('Enter name for new infobase in 1C launcher') : t('Enter infobase name in KOT'),
                value: sanitizeDisplayName(options?.defaultName || path.basename(selectedInfobasePath) || 'KOT Infobase'),
                ignoreFocusOut: true,
                validateInput: value => value.trim()
                    ? null
                    : t('Infobase name cannot be empty.')
            });
            if (launcherName === undefined) {
                return null;
            }

            return {
                infobasePath: selectedInfobasePath,
                launcherRegistrationName: sanitizeDisplayName(launcherName)
            };
        }

        currentDefaultUri = vscode.Uri.file(selectedInfobasePath);
        const choice = await kotUi.showErrorMessage(validationError, chooseAnotherFolderLabel);
        if (choice !== chooseAnotherFolderLabel) {
            return null;
        }
    }
}

function getOutputTail(output: string, maxLength: number = 4000): string {
    const normalizedOutput = output.trim();
    if (!normalizedOutput) {
        return '';
    }

    return normalizedOutput.length <= maxLength
        ? normalizedOutput
        : normalizedOutput.slice(-maxLength);
}

function appendInfobaseAuthenticationArgs(args: string[], authentication: InfobaseAuthentication | null): string[] {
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

export function isInfobaseAuthenticationError(message: string): boolean {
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

async function promptInfobaseAuthentication(
    t: Translator,
    initialAuthentication: InfobaseAuthentication | null,
    retryMode: boolean
): Promise<InfobaseAuthentication | undefined> {
    const username = await kotUi.showInputBox({
        title: retryMode
            ? t('Infobase authentication failed. Enter infobase login')
            : t('Enter infobase login'),
        placeHolder: t('Leave empty if the infobase has no users'),
        value: (initialAuthentication?.username || '').trim(),
        ignoreFocusOut: true
    });
    if (username === undefined) {
        return undefined;
    }

    const normalizedUsername = username.trim();
    if (!normalizedUsername) {
        return { username: '', password: '' };
    }

    const password = await kotUi.showInputBox({
        title: t('Enter infobase password'),
        placeHolder: t('Password can be empty'),
        value: initialAuthentication?.password || '',
        password: true,
        ignoreFocusOut: true
    });
    if (password === undefined) {
        return undefined;
    }

    return {
        username: normalizedUsername,
        password
    };
}

export function getCachedInfobaseAuthentication(
    infobasePath: string
): { username: string; password: string } | null {
    return INFOBASE_AUTH_CACHE.get(normalizePathForCompare(infobasePath)) || null;
}

export async function promptAndCacheInfobaseAuthentication(
    t: Translator,
    infobasePath: string
): Promise<{ username: string; password: string } | null | undefined> {
    const key = normalizePathForCompare(infobasePath);
    const cached = INFOBASE_AUTH_CACHE.get(key) || null;
    const result = await promptInfobaseAuthentication(t, cached, false);
    if (result) {
        INFOBASE_AUTH_CACHE.set(key, result);
    }
    return result;
}

async function resolveConfiguredOneCDesignerExePath(
    t: Translator,
    preferredOneCClientExePath?: string | null
): Promise<string> {
    if (process.platform !== 'win32') {
        throw new Error(t('1C Designer operations are supported only on Windows.'));
    }

    const configuredClientPath = normalizePreferredPlatformClientExePath(preferredOneCClientExePath)
        || (await ensureOneCPlatformsCatalogInitialized())[0]?.clientExePath
        || '';
    if (!configuredClientPath) {
        throw new Error(t('No 1C platforms are configured. Configure them in settings or open the platform manager.'));
    }
    if (!fs.existsSync(configuredClientPath)) {
        throw new Error(t('1C:Enterprise client file not found at path: {0}', configuredClientPath));
    }

    const designerPath = resolveOneCDesignerExePath(configuredClientPath);
    if (!designerPath || !fs.existsSync(designerPath)) {
        throw new Error(t('1C Designer executable was not found next to client path: {0}', configuredClientPath));
    }

    return designerPath;
}

async function resolveConfiguredOneCClientExePath(
    t: Translator,
    preferredOneCClientExePath?: string | null
): Promise<string> {
    if (process.platform !== 'win32') {
        throw new Error(t('1C client launch is supported only on Windows.'));
    }

    const configuredClientPath = normalizePreferredPlatformClientExePath(preferredOneCClientExePath)
        || (await ensureOneCPlatformsCatalogInitialized())[0]?.clientExePath
        || '';
    if (!configuredClientPath) {
        throw new Error(t('No 1C platforms are configured. Configure them in settings or open the platform manager.'));
    }
    if (!fs.existsSync(configuredClientPath)) {
        throw new Error(t('1C:Enterprise client file not found at path: {0}', configuredClientPath));
    }

    return configuredClientPath;
}

function isSharedStartupInfobase(infobasePath: string): boolean {
    const startupPaths = getSharedStartupInfobasePaths();
    const fileInfobasePath = getFileInfobasePath(infobasePath);
    return !!startupPaths && !!fileInfobasePath
        && normalizePathForCompare(fileInfobasePath) === normalizePathForCompare(startupPaths.infobaseDirectory);
}

async function getManagedInfobaseConfiguredPlatformClientExePath(
    context: vscode.ExtensionContext,
    infobasePath: string,
    t: Translator
): Promise<string | null> {
    if (isSharedStartupInfobase(infobasePath)) { return (await resolveSharedStartupPlatform(t))?.clientExePath ?? null; }
    return getManagedInfobasePreferredPlatformClientExePath(context, infobasePath);
}

async function runOneCCommand(
    exePath: string,
    args: string[],
    cwd: string,
    stepTitle: string,
    outFilePath: string,
    channel: vscode.OutputChannel,
    t: Translator
): Promise<void> {
    const effectiveArgs = [...args, '/Out', outFilePath];
    channel.appendLine(t('Infobase step: {0}', stepTitle));
    channel.appendLine(t('Resolved 1C command: {0}', formatProcessCommandForDisplay(exePath, effectiveArgs)));

    await new Promise<void>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const child = cp.spawn(exePath, effectiveArgs, {
            cwd,
            shell: false,
            windowsHide: true
        });

        child.stdout?.on('data', data => {
            const chunk = data.toString();
            stdout += chunk;
            channel.append(chunk);
        });

        child.stderr?.on('data', data => {
            const chunk = data.toString();
            stderr += chunk;
            channel.append(chunk);
        });

        child.on('error', error => reject(error));
        child.on('close', async code => {
            if (code === 0) {
                resolve();
                return;
            }

            let designerLog = '';
            if (await pathExists(outFilePath)) {
                try {
                    designerLog = await readUtf8File(outFilePath);
                } catch {
                    // Ignore designer log read failures.
                }
            }

            reject(new Error(
                t(
                    '1C command for "{0}" exited with code {1}. Output tail: {2}',
                    stepTitle,
                    String(code ?? 'unknown'),
                    getOutputTail(`${stderr}\n${stdout}\n${designerLog}`) || t('<empty output>')
                )
            ));
        });
    });
}

async function runInfobaseDesignerCommandWithAuthRetry(
    t: Translator,
    designerExePath: string,
    infobasePath: string,
    args: string[],
    cwd: string,
    stepTitle: string,
    outFilePath: string,
    channel: vscode.OutputChannel
): Promise<void> {
    const authCacheKey = normalizePathForCompare(infobasePath);
    let authentication = INFOBASE_AUTH_CACHE.get(authCacheKey) || null;

    for (;;) {
        try {
            await runOneCCommand(
                designerExePath,
                appendInfobaseAuthenticationArgs(args, authentication),
                cwd,
                stepTitle,
                outFilePath,
                channel,
                t
            );
            if (authentication) {
                INFOBASE_AUTH_CACHE.set(authCacheKey, authentication);
            } else {
                INFOBASE_AUTH_CACHE.delete(authCacheKey);
            }
            return;
        } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            if (!isInfobaseAuthenticationError(message)) {
                throw error;
            }

            INFOBASE_AUTH_CACHE.delete(authCacheKey);
            channel.appendLine(t('Infobase authentication is required for this operation. Requesting credentials.'));
            const providedAuthentication = await promptInfobaseAuthentication(t, authentication, authentication !== null);
            if (!providedAuthentication) {
                throw new Error(t('Operation was cancelled because infobase authentication credentials were not provided.'));
            }

            authentication = providedAuthentication;
            channel.appendLine(t('Retrying infobase operation using user "{0}".', authentication.username));
        }
    }
}

async function launchOneCDetached(
    exePath: string,
    args: string[],
    channel: vscode.OutputChannel,
    t: Translator,
    infobasePath: string
): Promise<void> {
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    channel.appendLine(t('Launching 1C process for infobase: {0}', infobasePath));
    channel.appendLine(t('Resolved 1C command: {0}', formatProcessCommandForDisplay(exePath, args)));

    await new Promise<void>((resolve, reject) => {
        try {
            const child = cp.spawn(exePath, args, {
                cwd: workspaceRootPath,
                shell: false,
                windowsHide: false,
                detached: true,
                stdio: 'ignore'
            });
            const mode = args[0]?.toUpperCase();
            managedInfobaseRuntimeTracker.track(infobasePath, child,
                mode === 'ENTERPRISE' ? 'enterprise' : mode === 'DESIGNER' ? 'designer' : undefined);
            child.on('error', error => reject(error));
            child.unref();
            resolve();
        } catch (error) {
            reject(error);
        }
    });
}

async function clearInfobaseDirectoryContents(infobasePath: string): Promise<void> {
    const entries = await fs.promises.readdir(infobasePath, { withFileTypes: true });
    for (const entry of entries) {
        await fs.promises.rm(path.join(infobasePath, entry.name), { recursive: true, force: true });
    }
}

async function moveDirectoryWithFallback(
    sourcePath: string,
    destinationPath: string
): Promise<void> {
    try {
        await fs.promises.rename(sourcePath, destinationPath);
        return;
    } catch (error: unknown) {
        const code = error && typeof error === 'object' && 'code' in error
            ? String((error as NodeJS.ErrnoException).code || '')
            : '';
        if (code !== 'EXDEV') {
            throw error;
        }
    }

    await fs.promises.cp(sourcePath, destinationPath, {
        recursive: true,
        force: false,
        errorOnExist: true
    });
    await fs.promises.rm(sourcePath, { recursive: true, force: true });
}

function validateInfobaseMoveTarget(
    t: Translator,
    currentInfobasePath: string,
    nextInfobasePath: string
): string | null {
    const resolvedCurrentPath = path.resolve(currentInfobasePath);
    const resolvedNextPath = path.resolve(nextInfobasePath);
    if (normalizePathForCompare(resolvedCurrentPath) === normalizePathForCompare(resolvedNextPath)) {
        return t('Choose a different target directory for the infobase.');
    }

    const targetParentDirectory = path.dirname(resolvedNextPath);
    if (!fs.existsSync(targetParentDirectory)) {
        return t('Parent directory does not exist: {0}', targetParentDirectory);
    }

    if (fs.existsSync(resolvedNextPath)) {
        return t('Target directory already exists: {0}', resolvedNextPath);
    }

    return null;
}

function validateExistingInfobaseReassignmentTarget(
    t: Translator,
    currentInfobasePath: string,
    nextInfobasePath: string
): string | null {
    const resolvedCurrentPath = path.resolve(currentInfobasePath);
    const resolvedNextPath = path.resolve(nextInfobasePath);
    if (normalizePathForCompare(resolvedCurrentPath) === normalizePathForCompare(resolvedNextPath)) {
        return t('Choose a different target directory for the infobase.');
    }

    if (!fs.existsSync(resolvedNextPath)) {
        return t('Target infobase path does not exist: {0}', resolvedNextPath);
    }

    const targetStat = fs.statSync(resolvedNextPath);
    if (!targetStat.isDirectory()) {
        return t('Target infobase path must be a directory: {0}', resolvedNextPath);
    }

    if (!fs.existsSync(path.join(resolvedNextPath, INFOBASE_MARKER_FILE_NAME))) {
        return t('Selected directory does not look like a ready file infobase: {0}', resolvedNextPath);
    }

    return null;
}

async function assertInfobaseNotBusy(
    infobasePath: string,
    t: Translator
): Promise<void> {
    const fileInfobasePath = getFileInfobaseDirectory(infobasePath);
    if (!fileInfobasePath) {
        return;
    }

    const markerPath = path.join(fileInfobasePath, INFOBASE_MARKER_FILE_NAME);
    if (!(await pathExists(markerPath))) {
        return;
    }

    const probePath = markerPath + '.kot-busy-check-' + Date.now();
    try {
        await fs.promises.rename(markerPath, probePath);
    } catch {
        throw new Error(t('Infobase appears to be in use and cannot be modified right now: {0}', fileInfobasePath));
    }
    // A failed rollback must stop the operation before any destructive step.
    await fs.promises.rename(probePath, markerPath);
}

function assertFileInfobaseRecord(
    t: Translator,
    infobase: ManagedInfobaseRecord,
    operationTitle: string
): string {
    const fileInfobasePath = getFileInfobaseDirectory(infobase.infobasePath);
    if (fileInfobasePath) {
        return fileInfobasePath;
    }

    throw new Error(t('"{0}" is available only for file-based infobases.', operationTitle));
}

function assertNonWebInfobaseReference(
    t: Translator,
    infobasePath: string,
    operationTitle: string
): void {
    if (getInfobaseKind(infobasePath) === 'web') {
        throw new Error(t('"{0}" is not supported for web infobases.', operationTitle));
    }
}

function assertNonWebInfobaseRecord(
    t: Translator,
    infobase: ManagedInfobaseRecord,
    operationTitle: string
): void {
    assertNonWebInfobaseReference(t, infobase.infobasePath, operationTitle);
}

export async function createInfobaseWithLauncherRegistration(
    context: vscode.ExtensionContext,
    infobasePath: string,
    launcherRegistrationName: string,
    options?: { addRoles?: ManagedInfobaseRole[]; progressTitle?: string; templateFilePath?: string }
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const designerExePath = await resolveConfiguredOneCDesignerExePath(t);
    const output = getInfobaseManagerOutputChannel();
    const logsDirectory = path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'infobase-manager', 'logs');
    await ensureDirectory(logsDirectory);
    await ensureDirectory(path.dirname(infobasePath));

    const safeBaseName = path.basename(infobasePath).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'infobase';
    const logPath = path.join(logsDirectory, `${Date.now()}-${safeBaseName}-create.log`);

    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: options?.progressTitle || t('Creating infobase...'),
            cancellable: false
        },
        async progress => {
            progress.report({ message: t('Creating file infobase...') });
            await ensureDirectory(infobasePath);
            await runOneCCommand(
                designerExePath,
                templateCreationArguments(buildFileInfobaseConnectionArgument(infobasePath, { trailingSemicolon: true, commandLine: true }), options?.templateFilePath),
                workspaceRootPath,
                t('Create infobase'),
                logPath,
                output,
                t
            );
            await rememberManualInfobase(context, infobasePath, launcherRegistrationName);
            if (await registrationConsent(t, launcherRegistrationName)) {
                progress.report({ message: t('Registering infobase in 1C launcher...') });
                await registerInfobaseInLauncher(infobasePath, launcherRegistrationName, 'confirmed');
            }
        }
    );

    await updateManagedInfobaseMetadata(context, infobasePath, {
        displayName: launcherRegistrationName,
        addRoles: options?.addRoles || [],
        stateHint: options?.templateFilePath ? 'ready' : 'empty'
    });
}

export async function createInfobaseInteractive(
    context: vscode.ExtensionContext,
    options?: { defaultName?: string; defaultDirectoryPath?: string | null; addRoles?: ManagedInfobaseRole[]; }
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const mode = await kotUi.showQuickPick([
        { label: t('Empty infobase without configuration'), templateKind: 'blank' as const },
        { label: t('Empty infobase from configuration template'), templateKind: 'configuration' as const },
        { label: t('Demo infobase from template'), templateKind: 'demo' as const }
    ], { title: t('Create infobase'), ignoreFocusOut: true });
    if (!mode) { return null; }
    let templateFilePath: string | undefined;
    if (mode.templateKind !== 'blank') {
        const { pickInstalledInfobaseTemplate } = await import('./oneCInfobaseTemplatePicker.js');
        const template = await pickInstalledInfobaseTemplate(mode.templateKind, t);
        if (!template) { return null; }
        templateFilePath = template.filePath;
    }
    const creationTarget = await promptNewInfobaseTarget(context, t, {
        defaultName: options?.defaultName,
        defaultDirectoryPath: options?.defaultDirectoryPath || null
    });
    if (!creationTarget) {
        return null;
    }

    await createInfobaseWithLauncherRegistration(
        context,
        creationTarget.infobasePath,
        creationTarget.launcherRegistrationName,
        {
            addRoles: options?.addRoles || [], templateFilePath
        }
    );

    return creationTarget.infobasePath;
}

function getManagedInfobaseStateHint(record: ManagedInfobaseRecord): ManagedInfobaseStateHint | null {
    if (record.state === 'ready' || record.state === 'empty' || record.state === 'dirty') {
        return record.state;
    }

    return null;
}

export async function copyInfobaseInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const fileInfobasePath = assertFileInfobaseRecord(t, infobase, t('Copy infobase'));
    if (!infobase.exists) {
        throw new Error(t('Infobase directory does not exist and cannot be copied: {0}', fileInfobasePath));
    }

    const sourceDisplayName = sanitizeDisplayName(
        infobase.launcherName
        || infobase.displayName
        || getInfobaseDisplayNameFallback(fileInfobasePath)
        || 'KOT Infobase'
    );
    const copyTarget = await promptNewInfobaseTarget(context, t, {
        defaultName: t('Copy of {0}', sourceDisplayName),
        defaultDirectoryPath: path.dirname(fileInfobasePath),
        chooseFolderTitle: t('Choose folder for copied infobase'),
        launcherNameTitle: t('Enter name for copied infobase in 1C launcher')
    });
    if (!copyTarget) {
        return null;
    }

    await assertInfobaseNotBusy(fileInfobasePath, t);
    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Copying infobase...'),
            cancellable: false
        },
        async progress => {
            progress.report({ message: t('Copying infobase files...') });
            await ensureDirectory(path.dirname(copyTarget.infobasePath));
            await copyDirectoryContents(fileInfobasePath, copyTarget.infobasePath);

            await rememberManualInfobase(context, copyTarget.infobasePath, copyTarget.launcherRegistrationName);
            if (await registrationConsent(t, copyTarget.launcherRegistrationName)) {
                progress.report({ message: t('Registering copied infobase in 1C launcher...') });
                await registerInfobaseInLauncher(copyTarget.infobasePath, copyTarget.launcherRegistrationName, 'confirmed');
            }
        }
    );

    await updateManagedInfobaseMetadata(context, copyTarget.infobasePath, {
        displayName: copyTarget.launcherRegistrationName,
        startupParametersMode: infobase.startupParametersMode,
        startupParameters: infobase.startupParameters,
        stateHint: getManagedInfobaseStateHint(infobase)
    });

    return copyTarget.infobasePath;
}

export async function exportInfobaseToDtInteractive(
    context: vscode.ExtensionContext,
    infobasePath: string,
    deleting: readonly string[] = [],
    backups: ReadonlySet<string> = new Set()
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    assertNonWebInfobaseReference(t, infobasePath, t('Export DT'));
    const designerExePath = await resolveConfiguredOneCDesignerExePath(
        t,
        await getManagedInfobaseConfiguredPlatformClientExePath(context, infobasePath, t)
    );
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const output = getInfobaseManagerOutputChannel();
    const defaultUri = vscode.Uri.file(path.join(
        getInfobaseDefaultArtifactDirectory(infobasePath, workspaceRootPath),
        `${getInfobaseFileStem(infobasePath)}.dt`
    ));
    const selectedTarget = await kotUi.showSaveDialog({
        title: t('Choose target DT file'),
        saveLabel: t('Export DT'),
        defaultUri,
        filters: {
            [t('1C DT files (*.dt)')]: ['dt']
        }
    });
    if (!selectedTarget) {
        return null;
    }

    const targetDtPath = path.resolve(selectedTarget.fsPath);
    if (deleting.length) {
        const parent = await fs.promises.realpath(path.dirname(targetDtPath));
        if (deleting.some(directory => containsPath(directory, parent)) || backups.has(normalizePathForCompare(targetDtPath))
            || await pathExists(targetDtPath)) {
            throw new Error(t('Choose a new DT file outside all folders being deleted.'));
        }
    }
    const logsDirectory = path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'infobase-manager', 'logs');
    await ensureDirectory(logsDirectory);
    const logPath = path.join(
        logsDirectory,
        `${Date.now()}-${getInfobaseFileStem(infobasePath)}-dump-dt.log`
    );
    const designerArgs = [
        'DESIGNER',
        '/DisableStartupDialogs',
        '/DisableStartupMessages',
        '/IBConnectionString',
        buildInfobaseConnectionArgument(infobasePath, { commandLine: true }),
        '/DumpIB',
        targetDtPath
    ];

    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Exporting infobase to DT...'),
            cancellable: false
        },
        async () => {
            await runInfobaseDesignerCommandWithAuthRetry(
                t,
                designerExePath,
                infobasePath,
                designerArgs,
                workspaceRootPath,
                t('Export infobase to DT'),
                logPath,
                output
            );
        }
    );

    if (deleting.length && !(await fs.promises.stat(targetDtPath)).size) { throw new Error(t('DT backup is empty.')); }
    if (!deleting.length) { void kotUi.showInformationMessage(t('Infobase exported to DT: {0}', targetDtPath)); }
    return targetDtPath;
}

export async function exportInfobaseConfigurationToCfInteractive(
    context: vscode.ExtensionContext,
    infobasePath: string
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    assertNonWebInfobaseReference(t, infobasePath, t('Save CF'));
    const designerExePath = await resolveConfiguredOneCDesignerExePath(
        t,
        await getManagedInfobaseConfiguredPlatformClientExePath(context, infobasePath, t)
    );
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const output = getInfobaseManagerOutputChannel();
    const defaultUri = vscode.Uri.file(path.join(
        getInfobaseDefaultArtifactDirectory(infobasePath, workspaceRootPath),
        `${getInfobaseFileStem(infobasePath)}.cf`
    ));
    const selectedTarget = await kotUi.showSaveDialog({
        title: t('Choose target CF file'),
        saveLabel: t('Save CF'),
        defaultUri,
        filters: {
            [t('1C configuration files (*.cf)')]: ['cf']
        }
    });
    if (!selectedTarget) {
        return null;
    }

    const targetCfPath = path.resolve(selectedTarget.fsPath);
    const logsDirectory = path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'infobase-manager', 'logs');
    await ensureDirectory(logsDirectory);
    const logPath = path.join(
        logsDirectory,
        `${Date.now()}-${getInfobaseFileStem(infobasePath)}-dump-cfg.log`
    );
    const designerArgs = [
        'DESIGNER',
        '/DisableStartupDialogs',
        '/DisableStartupMessages',
        '/IBConnectionString',
        buildInfobaseConnectionArgument(infobasePath, { commandLine: true }),
        '/DumpCfg',
        targetCfPath
    ];

    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Saving infobase configuration to CF...'),
            cancellable: false
        },
        async () => {
            await runInfobaseDesignerCommandWithAuthRetry(
                t,
                designerExePath,
                infobasePath,
                designerArgs,
                workspaceRootPath,
                t('Save infobase configuration to CF'),
                logPath,
                output
            );
        }
    );

    void kotUi.showInformationMessage(t('Configuration saved to CF: {0}', targetCfPath));
    return targetCfPath;
}

export async function recreateInfobaseInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const fileInfobasePath = assertFileInfobaseRecord(t, infobase, t('Recreate infobase'));
    const confirmation = await kotUi.showWarningMessage(
        t('Recreate infobase "{0}" and delete all current files?', infobase.displayName),
        { modal: true },
        t('Recreate')
    );
    if (confirmation !== t('Recreate')) {
        return;
    }

    const backupMode = await kotUi.showQuickPick(
        [
            {
                label: t('No backup DT'),
                detail: t('Delete infobase contents without exporting a backup DT first.'),
                modeKey: 'skip' as const
            },
            {
                label: t('Backup to DT before recreate'),
                detail: t('Export a DT backup before deleting infobase contents.'),
                modeKey: 'backup' as const
            }
        ],
        {
            title: t('Backup infobase "{0}" before recreate?', infobase.displayName),
            ignoreFocusOut: true
        }
    );
    if (!backupMode) {
        return;
    }

    const tBackupPath = backupMode.modeKey === 'backup'
        ? await exportInfobaseToDtInteractive(context, infobase.infobasePath)
        : null;
    if (backupMode.modeKey === 'backup' && !tBackupPath) {
        return;
    }

    await assertInfobaseNotBusy(fileInfobasePath, t);

    const designerExePath = await resolveConfiguredOneCDesignerExePath(
        t,
        await getManagedInfobaseConfiguredPlatformClientExePath(context, infobase.infobasePath, t)
    );
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const output = getInfobaseManagerOutputChannel();
    const logsDirectory = path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'infobase-manager', 'logs');
    await ensureDirectory(logsDirectory);
    const safeBaseName = getInfobaseFileStem(fileInfobasePath, infobase.displayName);
    const recreateLogPath = path.join(logsDirectory, `${Date.now()}-${safeBaseName}-recreate.log`);

    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Recreating infobase...'),
            cancellable: false
        },
        async progress => {
            progress.report({ message: t('Deleting existing infobase files...') });
            await clearInfobaseDirectoryContents(fileInfobasePath);

            progress.report({ message: t('Creating fresh infobase...') });
            await ensureDirectory(fileInfobasePath);
            await runOneCCommand(
                designerExePath,
                ['CREATEINFOBASE', buildFileInfobaseConnectionArgument(fileInfobasePath, { trailingSemicolon: true, commandLine: true })],
                workspaceRootPath,
                t('Create infobase'),
                recreateLogPath,
                output,
                t
            );

            if (launcherEnabled() && infobase.launcherName) {
                progress.report({ message: t('Refreshing infobase registration in 1C launcher...') });
                await registerInfobaseInLauncher(fileInfobasePath, infobase.launcherName);
            }
        }
    );

    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        addRoles: infobase.roles,
        stateHint: 'empty'
    });
}

export async function restoreInfobaseFromDtInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord,
    source: 'dtFile' | 'template' = 'dtFile'
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    assertNonWebInfobaseRecord(t, infobase, t('Restore from DT'));
    let dtPath: string;
    if (source === 'template') {
        const { pickInstalledInfobaseTemplate } = await import('./oneCInfobaseTemplatePicker.js');
        const template = await pickInstalledInfobaseTemplate('demo', t);
        if (!template) { return; }
        dtPath = path.resolve(template.filePath);
    } else {
        const selectedFile = await kotUi.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            title: t('Choose DT file'),
            openLabel: t('Restore DT'),
            filters: {
                [t('1C DT files (*.dt)')]: ['dt']
            }
        });
        if (!selectedFile || selectedFile.length === 0) {
            return;
        }
        dtPath = path.resolve(selectedFile[0].fsPath);
    }

    const confirmation = buildDestructiveInfobaseImportConfirmation(
        'dt',
        dtPath,
        infobase,
        t
    );
    const answer = await kotUi.showWarningMessage(
        confirmation.title,
        { modal: true, detail: confirmation.detail },
        confirmation.confirmLabel
    );
    if (answer !== confirmation.confirmLabel) {
        return;
    }

    await assertInfobaseNotBusy(infobase.infobasePath, t);
    const designerExePath = await resolveConfiguredOneCDesignerExePath(
        t,
        await getManagedInfobaseConfiguredPlatformClientExePath(context, infobase.infobasePath, t)
    );
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const output = getInfobaseManagerOutputChannel();
    const logsDirectory = path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'infobase-manager', 'logs');
    await ensureDirectory(logsDirectory);
    const logPath = path.join(
        logsDirectory,
        `${Date.now()}-${getInfobaseFileStem(infobase.infobasePath, infobase.displayName)}-restore-dt.log`
    );
    const designerArgs = [
        'DESIGNER',
        '/DisableStartupDialogs',
        '/DisableStartupMessages',
        '/IBConnectionString',
        buildInfobaseConnectionArgument(infobase.infobasePath, { commandLine: true }),
        '/RestoreIB',
        dtPath
    ];

    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Restoring infobase from DT...'),
            cancellable: false
        },
        async () => {
            await runInfobaseDesignerCommandWithAuthRetry(
                t,
                designerExePath,
                infobase.infobasePath,
                designerArgs,
                workspaceRootPath,
                t('Restore infobase from DT'),
                logPath,
                output
            );
        }
    );

    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        addRoles: infobase.roles,
        stateHint: 'ready'
    });
    void kotUi.showInformationMessage(t('Infobase restored from DT: {0}', infobase.displayName));
}

export async function updateInfobaseConfigurationInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord,
    modeHint?: 'sourceDirectory' | 'cfFile' | 'template'
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    assertNonWebInfobaseRecord(t, infobase, t('Update configuration'));
    const workspaceRootPath = getWorkspaceRootPath() || process.cwd();
    const configuredSourceDirectoryRaw = (
        workspaceSettings.getConfiguration('kotTestToolkit').get<string>('formExplorer.configurationSourceDirectory')
        || ''
    ).trim();
    const configuredSourceDirectory = configuredSourceDirectoryRaw
        ? resolveWorkspaceRelativePath(configuredSourceDirectoryRaw, workspaceRootPath)
        : '';

    const choices = [
        {
            label: t('Update from configured source directory'),
            description: configuredSourceDirectory || t('Configuration source directory is not configured.'),
            detail: t('Load configuration from the directory set in Form Explorer settings and update DB configuration.'),
            modeKey: 'sourceDirectory' as const
        },
        {
            label: t('Update from installed template'),
            description: t('Use a .cf from the installed tmplts catalog.'),
            detail: t('Select an installed configuration version and update the infobase configuration.'),
            modeKey: 'template' as const
        },
        {
            label: t('Update from .cf file'),
            description: infobase.locationLabel,
            detail: t('Choose a custom .cf file and load it into the infobase.'),
            modeKey: 'cfFile' as const
        }
    ];
    const selection = modeHint
        ? choices.find(choice => choice.modeKey === modeHint)
        : await kotUi.showQuickPick(choices, {
            title: t('Update configuration for "{0}"', infobase.displayName),
            ignoreFocusOut: true
        });
    if (!selection) {
        return;
    }

    let commandArgs: string[];
    let importSourcePath: string;
    let logSuffix = 'update-cfg';
    if (selection.modeKey === 'sourceDirectory') {
        if (!configuredSourceDirectory || !(await directoryExists(configuredSourceDirectory))) {
            throw new Error(
                t('Form Explorer configuration source directory is not configured or not found. Set kotTestToolkit.formExplorer.configurationSourceDirectory.')
            );
        }
        commandArgs = [
            '/LoadConfigFromFiles',
            configuredSourceDirectory,
            '/UpdateDBCfg'
        ];
        importSourcePath = configuredSourceDirectory;
        logSuffix = 'update-from-source';
    } else if (selection.modeKey === 'template') {
        const { pickInstalledInfobaseTemplate } = await import('./oneCInfobaseTemplatePicker.js');
        const template = await pickInstalledInfobaseTemplate('configuration', t);
        if (!template) { return; }
        importSourcePath = template.filePath;
        commandArgs = ['/LoadCfg', importSourcePath, '/UpdateDBCfg'];
        logSuffix = 'update-from-template';
    } else {
        const selectedCfFile = await kotUi.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: false,
            canSelectMany: false,
            title: t('Choose CF file'),
            openLabel: t('Load CF'),
            filters: {
                [t('1C configuration files (*.cf)')]: ['cf']
            }
        });
        if (!selectedCfFile || selectedCfFile.length === 0) {
            return;
        }

        importSourcePath = path.resolve(selectedCfFile[0].fsPath);
        commandArgs = [
            '/LoadCfg',
            importSourcePath,
            '/UpdateDBCfg'
        ];
        logSuffix = 'update-from-cf';
    }

    const confirmation = buildDestructiveInfobaseImportConfirmation(
        selection.modeKey === 'sourceDirectory' ? 'sourceDirectory' : 'cf',
        importSourcePath,
        infobase,
        t
    );
    const answer = await kotUi.showWarningMessage(
        confirmation.title,
        { modal: true, detail: confirmation.detail },
        confirmation.confirmLabel
    );
    if (answer !== confirmation.confirmLabel) {
        return;
    }

    await assertInfobaseNotBusy(infobase.infobasePath, t);
    const designerExePath = await resolveConfiguredOneCDesignerExePath(
        t,
        await getManagedInfobaseConfiguredPlatformClientExePath(context, infobase.infobasePath, t)
    );
    const output = getInfobaseManagerOutputChannel();
    const logsDirectory = path.join(workspaceRootPath, '.vscode', 'kot-runtime', 'infobase-manager', 'logs');
    await ensureDirectory(logsDirectory);
    const logPath = path.join(
        logsDirectory,
        `${Date.now()}-${getInfobaseFileStem(infobase.infobasePath, infobase.displayName)}-${logSuffix}.log`
    );
    const designerArgs = [
        'DESIGNER',
        '/DisableStartupDialogs',
        '/DisableStartupMessages',
        '/IBConnectionString',
        buildInfobaseConnectionArgument(infobase.infobasePath, { commandLine: true }),
        ...commandArgs
    ];

    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Updating infobase configuration...'),
            cancellable: false
        },
        async () => {
            await runInfobaseDesignerCommandWithAuthRetry(
                t,
                designerExePath,
                infobase.infobasePath,
                designerArgs,
                workspaceRootPath,
                t('Update infobase configuration'),
                logPath,
                output
            );
        }
    );

    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        addRoles: infobase.roles,
        stateHint: 'ready'
    });
    void kotUi.showInformationMessage(t('Infobase configuration updated: {0}', infobase.displayName));
}

export async function renameInfobaseInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const nextDisplayName = await kotUi.showInputBox({
        title: t('Rename infobase'),
        value: infobase.displayName || infobase.launcherName || getInfobaseDisplayNameFallback(infobase.infobasePath) || 'KOT Infobase',
        ignoreFocusOut: true,
        validateInput: value => value.trim()
            ? null
            : t('Infobase name cannot be empty.')
    });
    if (nextDisplayName === undefined) {
        return null;
    }

    const normalizedDisplayName = sanitizeDisplayName(nextDisplayName);
    if (!normalizedDisplayName) {
        return null;
    }

    if (normalizedDisplayName === infobase.displayName
        && (!infobase.launcherRegistered || normalizedDisplayName === infobase.launcherName)) {
        return normalizedDisplayName;
    }

    if (launcherAvailable()) {
        await updateInfobaseInLauncher(infobase.infobasePath, {
            preferredName: normalizedDisplayName,
            confirmedOnce: true, translate: t
        });
    }

    await updateManualInfobaseDisplayNameIfPresent(context, infobase.infobasePath, normalizedDisplayName);
    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        displayName: normalizedDisplayName
    });
    return normalizedDisplayName;
}

export async function configureInfobaseStartupParametersInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const globalStartupParameters = getConfiguredGlobalStartupParameters();
    const currentStartupParametersMode = infobase.startupParametersMode;
    const selectedMode = await kotUi.showQuickPick(
        [
            {
                label: t('Do not use launch keys'),
                detail: currentStartupParametersMode === 'none'
                    ? t('Launch this infobase without additional startup parameters.')
                    : t('Clear per-base launch keys and do not apply workspace defaults.'),
                modeKey: 'none' as const
            },
            {
                label: t('Set custom launch keys'),
                detail: infobase.startupParameters || t('No launch keys are configured yet.'),
                modeKey: 'custom' as const
            },
            {
                label: t('Use workspace default launch keys'),
                detail: globalStartupParameters || t('Workspace-level launch keys are empty.'),
                modeKey: 'inherit' as const
            }
        ],
        {
            title: t('Launch keys for "{0}"', infobase.displayName),
            ignoreFocusOut: true
        }
    );
    if (!selectedMode) {
        return null;
    }

    if (selectedMode.modeKey === 'none') {
        await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
            startupParametersMode: 'none',
            startupParameters: null
        });
        return null;
    }

    if (selectedMode.modeKey === 'inherit') {
        await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
            startupParametersMode: 'inherit',
            startupParameters: null
        });
        return null;
    }

    const startupParameters = await kotUi.showInputBox({
        title: t('Enter launch keys for "{0}"', infobase.displayName),
        value: infobase.startupParameters || globalStartupParameters || '',
        placeHolder: t('Example: /L ru /RunModeOrdinaryApplication'),
        ignoreFocusOut: true
    });
    if (startupParameters === undefined) {
        return null;
    }

    const normalizedStartupParameters = sanitizeStartupParameters(startupParameters);
    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        startupParametersMode: normalizedStartupParameters ? 'custom' : 'none',
        startupParameters: normalizedStartupParameters
    });
    return normalizedStartupParameters;
}

async function prepareFolderChange(
    context: vscode.ExtensionContext, current: string, target: string, t: Translator
) {
    const key = normalizePathForCompare(target);
    if (getStoredManualEntries(context).some(entry => normalizePathForCompare(entry.infobasePath) === key)) {
        throw new Error(t('The target folder is already in KOT. Choose another folder or use the existing entry.'));
    }
    if (!launcherAvailable()) { return; }
    // A path change must keep the name in each launcher list, including local aliases.
    return prepareLauncherUpdate(current, { nextInfobasePath: target, confirmedOnce: true, translate: t });
}

export async function moveInfobaseInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const fileInfobasePath = assertFileInfobaseRecord(t, infobase, t('Move or rename infobase folder'));
    if (!infobase.exists) {
        throw new Error(t('Infobase directory does not exist and cannot be moved: {0}', fileInfobasePath));
    }

    const selectedParentDirectory = await kotUi.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        title: t('Choose target parent folder for infobase'),
        openLabel: t('Use this folder'),
        defaultUri: vscode.Uri.file(path.dirname(fileInfobasePath))
    });
    if (!selectedParentDirectory || selectedParentDirectory.length === 0) {
        return null;
    }

    const targetParentDirectory = path.resolve(selectedParentDirectory[0].fsPath);
    const targetFolderName = await kotUi.showInputBox({
        title: t('Enter target folder name'),
        value: path.basename(fileInfobasePath),
        ignoreFocusOut: true,
        validateInput: value => {
            const trimmedValue = value.trim();
            if (!trimmedValue) {
                return t('Infobase folder name cannot be empty.');
            }
            return validateInfobaseMoveTarget(
                t,
                fileInfobasePath,
                path.join(targetParentDirectory, trimmedValue)
            );
        }
    });
    if (targetFolderName === undefined) {
        return null;
    }

    const nextInfobasePath = path.resolve(targetParentDirectory, targetFolderName.trim());
    await assertKotPath?.(nextInfobasePath, true);
    const validationError = validateInfobaseMoveTarget(t, fileInfobasePath, nextInfobasePath);
    if (validationError) {
        throw new Error(validationError);
    }

    await assertInfobaseNotBusy(fileInfobasePath, t);
    await kotUi.withProgress(
        {
            location: vscode.ProgressLocation.Notification,
            title: t('Moving infobase...'),
            cancellable: false
        },
        async progress => {
            const applyLauncher = await prepareFolderChange(context, fileInfobasePath, nextInfobasePath, t);
            progress.report({ message: t('Moving infobase files...') });
            await ensureDirectory(path.dirname(nextInfobasePath));
            await moveDirectoryWithFallback(fileInfobasePath, nextInfobasePath);

            progress.report({ message: t('Updating infobase references...') });
            try {
                await applyLauncher?.();
            } catch (error) {
                try {
                    if (fs.existsSync(fileInfobasePath)) { throw new Error(t('Target directory already exists: {0}', fileInfobasePath)); }
                    await moveDirectoryWithFallback(nextInfobasePath, fileInfobasePath);
                } catch (rollbackError) {
                    // If the directory cannot be moved back, keep it reachable even for launcher-only bases.
                    await moveManagedInfobaseReferences(context, fileInfobasePath, nextInfobasePath);
                    await rememberManualInfobase(context, nextInfobasePath, infobase.displayName);
                    throw new Error(t('Launcher update and folder rollback failed. Check the infobase at {0} and the launcher backups. {1}',
                        nextInfobasePath, String(error) + ' / ' + String(rollbackError)));
                }
                throw error;
            }
        }
    );

    await moveManagedInfobaseReferences(context, fileInfobasePath, nextInfobasePath);
    await updateManagedInfobaseMetadata(context, nextInfobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        startupParametersMode: infobase.startupParametersMode,
        startupParameters: infobase.startupParameters,
        addRoles: infobase.roles,
        stateHint: infobase.markerExists
            ? 'ready'
            : (infobase.state === 'empty' ? 'empty' : 'dirty')
    });

    return nextInfobasePath;
}

export async function reassignInfobasePathInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const fileInfobasePath = assertFileInfobaseRecord(t, infobase, t('Reassign infobase folder'));
    const selectedDirectory = await kotUi.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        title: t('Choose existing infobase folder to assign'),
        openLabel: t('Use this folder'),
        defaultUri: vscode.Uri.file(path.dirname(fileInfobasePath))
    });
    if (!selectedDirectory || selectedDirectory.length === 0) {
        return null;
    }

    const nextInfobasePath = path.resolve(selectedDirectory[0].fsPath);
    const validationError = validateExistingInfobaseReassignmentTarget(t, fileInfobasePath, nextInfobasePath);
    if (validationError) {
        throw new Error(validationError);
    }

    const applyLauncher = await prepareFolderChange(context, fileInfobasePath, nextInfobasePath, t);
    await applyLauncher?.();

    await moveManagedInfobaseReferences(context, fileInfobasePath, nextInfobasePath);
    await updateManagedInfobaseMetadata(context, nextInfobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        startupParametersMode: infobase.startupParametersMode,
        startupParameters: infobase.startupParameters,
        addRoles: infobase.roles,
        stateHint: 'ready'
    });

    return nextInfobasePath;
}

export type InfobaseBatchOperation = 'forget' | 'unregister' | 'delete';

function containsPath(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function hasNestedTargets(paths: readonly string[]): boolean {
    const targets = new Set(paths.map(normalizePathForCompare));
    if (targets.size !== paths.length) { return true; }
    return paths.some(file => {
        let parent = path.dirname(file);
        while (parent !== file) {
            if (targets.has(normalizePathForCompare(parent))) { return true; }
            file = parent;
            parent = path.dirname(file);
        }
        return false;
    });
}

async function verifyDeletionTarget(record: ManagedInfobaseRecord, t: Translator): Promise<string> {
    const directory = assertFileInfobaseRecord(t, record, t('Delete infobase'));
    const resolved = path.resolve(directory);
    const marker = path.join(resolved, INFOBASE_MARKER_FILE_NAME);
    const roots = vscode.workspace.workspaceFolders ?? [];
    if (!record.exists || !record.markerExists || !path.isAbsolute(directory) || resolved === path.parse(resolved).root
        || record.roles.includes('startup') || roots.some(root => containsPath(resolved, root.uri.fsPath))
        || managedInfobaseRuntimeTracker.runningIdentities().has(record.id)
        || (await fs.promises.lstat(resolved)).isSymbolicLink()
        || normalizePathForCompare(await fs.promises.realpath(resolved)) !== normalizePathForCompare(resolved)
        || !(await fs.promises.lstat(marker)).isFile()) {
        throw new Error(t('Unsafe or busy infobase folder: {0}', directory));
    }
    await assertInfobaseNotBusy(resolved, t);
    return resolved;
}

export async function deleteInfobaseInteractive(context: vscode.ExtensionContext, infobase: ManagedInfobaseRecord): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    assertFileInfobaseRecord(t, infobase, t('Delete infobase'));
    if (!infobase.exists) {
        const forget = t('Remove missing infobase');
        const integrated = launcherEnabled();
        const question = integrated ? t('Remove missing infobase "{0}" from KOT and the launcher?', infobase.displayName)
            : t('Remove missing infobase "{0}" from KOT?', infobase.displayName);
        if (await kotUi.showWarningMessage(question, { modal: true }, forget) !== forget) { return; }
        if (integrated) { await unregisterInfobaseFromLauncher(infobase.infobasePath); }
        await purgeManagedInfobaseReferences(context, infobase.infobasePath);
        return;
    }
    await runInfobaseBatch(context, [infobase], 'delete', t);
}

export async function runInfobaseBatch(
    context: vscode.ExtensionContext, records: readonly ManagedInfobaseRecord[], operation: InfobaseBatchOperation, t: Translator
): Promise<readonly string[] | undefined> {
    if (!records.length) { return; }
    const paths = records.map(record => record.infobasePath);
    const count = String(records.length);
    const integrated = launcherEnabled();
    async function confirm(title: string, action: string): Promise<boolean> {
        const preview = records.slice(0, 6).map(record => record.displayName + ' — ' + record.locationLabel);
        const more = t('Review all {0} entries', count);
        const extra = records.length > preview.length ? [more] : [];
        if (extra.length) { preview.push('…'); }
        for (;;) {
            const answer = await kotUi.showWarningMessage(title, { modal: true, detail: preview.join('\n') }, action, ...extra);
            if (answer !== more) { return answer === action && integrated === launcherEnabled(); }
            await kotUi.showQuickPick(records.map(record => ({ label: record.displayName, description: record.locationLabel })),
                { title: more, matchOnDescription: true, ignoreFocusOut: true });
        }
    }
    if (operation !== 'delete') {
        if (operation === 'unregister' && !launcherAvailable()) { throw new Error(t('1C launcher integration is disabled.')); }
        const action = operation === 'forget' ? t('Remove from KOT') : t('Remove from launcher');
        const title = operation === 'forget' ? t('Remove {0} entries only from KOT? Files and launcher entries will remain.', count)
            : t('Remove {0} launcher entries? KOT will back up the list and keep these infobases in KOT.', count);
        if (!await confirm(title, action)) { return; }
        if (operation === 'forget') {
            await removeInfobasesFromKot(context, records);
        } else {
            if ((await unregisterInfobasesFromLauncher(paths, true)).status === 'removed') {
                await rememberInfobases(context, records, true);
                return paths;
            }
            void kotUi.showInformationMessage(t('No matching launcher registrations found.'));
        }
        return;
    }

    if (records.some(record => record.infobaseKind !== 'file' || !record.markerExists || !record.exists || record.roles.includes('startup'))
        || hasNestedTargets(paths)) {
        throw new Error(t('Select existing, separate file infobase folders only.'));
    }
    const proceed = t('Continue to deletion');
    const title = integrated ? t('Delete {0} folders with all their files and remove launcher registrations?', count)
        : t('Delete {0} folders with all their files? The launcher will stay unchanged unless you allow access.', count);
    if (!await confirm(title, proceed)) { return; }
    let allowOnce = false;
    if (!integrated && launcherAvailable() && !hasKotInteraction()) {
        const option = await vscode.window.showQuickPick([
            { label: t('Leave launcher unchanged'), allow: false },
            { label: t('Allow one-time removal from the 1C launcher'), allow: true }
        ], { title: t('Launcher access for this deletion only'), ignoreFocusOut: true });
        if (!option) { return; }
        allowOnce = option.allow;
    }
    const choice = await kotUi.showQuickPick([
        { label: t('Export DT backup before delete'), backup: true },
        { label: t('Delete without DT backup'), backup: false }
    ], { title: t('Back up the selected infobases?'), ignoreFocusOut: true });
    if (!choice) { return; }
    const typed = await kotUi.showInputBox({ title: t('Type {0} to confirm permanent deletion', count), ignoreFocusOut: true });
    if (typed !== count || integrated !== launcherEnabled()) { return; }
    const removed: ManagedInfobaseRecord[] = [];
    const skipped: string[] = [];
    const backups = new Set<string>();
    await kotUi.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Deleting infobases…'), cancellable: true },
        async (progress, token) => {
            for (const record of records) {
                if (token.isCancellationRequested || integrated !== launcherEnabled()) { break; }
                progress.report({ message: record.displayName, increment: 100 / records.length });
                try {
                    const directory = await verifyDeletionTarget(record, t);
                    if (choice.backup) {
                        const backup = await exportInfobaseToDtInteractive(context, directory, paths, backups);
                        if (!backup) { break; }
                        backups.add(normalizePathForCompare(backup));
                        await verifyDeletionTarget(record, t);
                    }
                    if (token.isCancellationRequested || integrated !== launcherEnabled()) { break; }
                    await fs.promises.rm(directory, { recursive: true });
                    removed.push(record);
                } catch (error) {
                    skipped.push(record.displayName + ' — ' + (error instanceof Error ? error.message : String(error)));
                }
            }
        });
    let unregistered: string[] = [];
    try {
        if (removed.length) { await removeInfobasesFromKot(context, removed, true); }
        if (removed.length && ((integrated && launcherEnabled()) || allowOnce)) {
            const deletedPaths = removed.map(record => record.infobasePath);
            if ((await unregisterInfobasesFromLauncher(deletedPaths, allowOnce)).status === 'removed') {
                unregistered = deletedPaths;
            }
        }
    } catch (error) {
        skipped.unshift(t('Files were deleted, but list cleanup failed: {0}', error instanceof Error ? error.message : String(error)));
    }
    const result = t('Deleted: {0}. Skipped: {1}.', String(removed.length), String(records.length - removed.length));
    if (skipped.length) { await kotUi.showWarningMessage(result, { modal: true, detail: skipped.slice(0, 6).join('\n') }); }
    else { void kotUi.showInformationMessage(result); }
    return unregistered;
}

export async function editInfobaseInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<string | null> {
    const t = await getTranslator(context.extensionUri);
    const selectionItems: Array<{
        label: string;
        detail: string;
        actionKey: 'rename' | 'move' | 'reassign' | 'startupParameters' | 'delete';
    }> = [
            {
                label: t('Rename infobase'),
                detail: launcherAvailable() ? t('Change the display name and update launcher registration if present.') : t('Enter infobase name in KOT'),
                actionKey: 'rename' as const
            },
            {
                label: t('Edit launch keys'),
                detail: t('Set custom 1C startup parameters for this infobase or switch back to workspace defaults.'),
                actionKey: 'startupParameters' as const
            }
        ];
    if (infobase.infobaseKind === 'file') {
        selectionItems.push(
            {
                label: t('Move or rename infobase folder'),
                detail: launcherAvailable() ? t('Move the file infobase directory and update launcher/manual references.') : t('Move or rename infobase folder'),
                actionKey: 'move'
            },
            {
                label: t('Reassign infobase folder'),
                detail: t('Keep the item, but point it to another existing file infobase directory.'),
                actionKey: 'reassign'
            },
            {
                label: t('Delete infobase'),
                detail: t('Permanently delete the infobase folder and its contents.'),
                actionKey: 'delete'
            }
        );
    }
    const selection = await kotUi.showQuickPick(
        selectionItems,
        {
            title: t('Edit "{0}"', infobase.displayName),
            ignoreFocusOut: true
        }
    );
    if (!selection) {
        return null;
    }

    switch (selection.actionKey) {
        case 'rename':
            await renameInfobaseInteractive(context, infobase);
            return infobase.infobasePath;
        case 'move':
            return await moveInfobaseInteractive(context, infobase);
        case 'reassign':
            return await reassignInfobasePathInteractive(context, infobase);
        case 'startupParameters':
            await configureInfobaseStartupParametersInteractive(context, infobase);
            return infobase.infobasePath;
        case 'delete':
            await deleteInfobaseInteractive(context, infobase);
            return null;
        default:
            return infobase.infobasePath;
    }
}

export async function addInfobaseToLauncherInteractive(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    if (!launcherAvailable()) { throw new Error(t('1C launcher integration is disabled.')); }
    const launcherName = await kotUi.showInputBox({
        title: t('Enter infobase name for 1C launcher'),
        value: infobase.displayName || infobase.launcherName || getInfobaseDisplayNameFallback(infobase.infobasePath) || 'KOT Infobase',
        ignoreFocusOut: true,
        validateInput: value => value.trim()
            ? null
            : t('Infobase launcher name cannot be empty.')
    });
    if (launcherName === undefined) {
        return;
    }

    const add = t('Add to launcher');
    if (await kotUi.showWarningMessage(t('Register "{0}" in the 1C launcher too?', launcherName.trim()),
        { modal: true, detail: infobase.locationLabel }, add) !== add) { return; }
    await registerInfobaseInLauncher(infobase.infobasePath, launcherName.trim(), 'confirmed');
}

export async function removeInfobaseFromLauncherInteractive(
    infobase: ManagedInfobaseRecord,
    context: vscode.ExtensionContext
): Promise<boolean> {
    const t = await getTranslator(context.extensionUri);
    if (!launcherAvailable()) { throw new Error(t('1C launcher integration is disabled.')); }
    const confirmation = await kotUi.showWarningMessage(
        t('Remove "{0}" from 1C launcher?', infobase.displayName),
        { modal: true },
        t('Remove from launcher')
    );
    if (confirmation !== t('Remove from launcher')) { return false; }
    if ((await unregisterInfobasesFromLauncher([infobase.infobasePath], true)).status !== 'removed') {
        void kotUi.showInformationMessage(t('No matching launcher registrations found.'));
        return false;
    }
    await rememberInfobases(context, [infobase], true);
    return true;
}

async function resolveManagedInfobaseLaunchPlatform(
    context: vscode.ExtensionContext,
    infobasePath: string,
    t: Translator,
    placeHolder: string,
    options?: ManagedInfobaseLaunchOptions
): Promise<{ platform: ConfiguredOneCPlatform; persistSelection: boolean } | null> {
    if (isSharedStartupInfobase(infobasePath)) {
        const platform = await resolveSharedStartupPlatform(t);
        if (!platform) { return null; }
        await ensureSharedStartupInfobaseReady(context, platform.clientExePath);
        return { platform, persistSelection: false };
    }
    const configuredPlatforms = await ensureOneCPlatformsCatalogInitialized();
    const explicitClientPath = normalizePreferredPlatformClientExePath(options?.preferredOneCClientExePath || null);
    if (explicitClientPath) {
        return {
            platform: resolveConfiguredPlatformByClientPath(configuredPlatforms, explicitClientPath) || {
                name: path.basename(explicitClientPath),
                clientExePath: explicitClientPath
            },
            persistSelection: true
        };
    }

    const storedClientPath = getManagedInfobasePreferredPlatformClientExePath(context, infobasePath);
    if (storedClientPath && !options?.forcePlatformPicker) {
        return {
            platform: resolveConfiguredPlatformByClientPath(configuredPlatforms, storedClientPath) || {
                name: path.basename(storedClientPath),
                clientExePath: storedClientPath
            },
            persistSelection: false
        };
    }

    const selectedPlatform = await resolveOneCPlatformForLaunch(t, {
        placeHolder,
        forcePicker: options?.forcePlatformPicker === true
    });
    if (!selectedPlatform) {
        return null;
    }

    return {
        platform: selectedPlatform,
        persistSelection: !options?.forcePlatformPicker
    };
}

async function resolvePreferredPlatformMetadataPatchValue(clientExePath: string): Promise<string | null> {
    const normalizedClientPath = normalizePreferredPlatformClientExePath(clientExePath);
    if (!normalizedClientPath) {
        return null;
    }

    const defaultClientPath = (await ensureOneCPlatformsCatalogInitialized())[0]?.clientExePath || '';
    return normalizePlatformPathForCompare(normalizedClientPath) === normalizePlatformPathForCompare(defaultClientPath)
        ? null
        : normalizedClientPath;
}

export async function openInfobaseInEnterprise(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord,
    options?: ManagedInfobaseLaunchOptions
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    const resolvedPlatform = await resolveManagedInfobaseLaunchPlatform(
        context,
        infobase.infobasePath,
        t,
        t('Select 1C platform for infobase launch'),
        options
    );
    if (!resolvedPlatform) {
        return;
    }

    const { platform: selectedPlatform, persistSelection } = resolvedPlatform;
    const clientExePath = selectedPlatform.clientExePath;
    if (!fs.existsSync(clientExePath)) {
        throw new Error(t('1C:Enterprise client file not found at path: {0}', clientExePath));
    }

    const output = getInfobaseManagerOutputChannel();
    const startupArgs = getManagedInfobaseStartupParameterArgs(context, infobase.infobasePath, {
        allowDialogSuppression: false
    });
    await launchOneCDetached(
        clientExePath,
        [
            'ENTERPRISE',
            '/IBConnectionString',
            buildInfobaseConnectionArgument(infobase.infobasePath, { trailingSemicolon: true, commandLine: true }),
            ...startupArgs
        ],
        output,
        t,
        infobase.infobasePath
    );
    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        lastLaunchAt: new Date().toISOString(),
        lastLaunchKind: 'enterprise',
        preferredPlatformClientExePath: persistSelection
            ? await resolvePreferredPlatformMetadataPatchValue(clientExePath)
            : undefined
    });
}

export async function openInfobaseInDesigner(
    context: vscode.ExtensionContext,
    infobase: ManagedInfobaseRecord,
    options?: ManagedInfobaseLaunchOptions
): Promise<void> {
    const t = await getTranslator(context.extensionUri);
    assertNonWebInfobaseRecord(t, infobase, t('Open in Designer'));
    const resolvedPlatform = await resolveManagedInfobaseLaunchPlatform(
        context,
        infobase.infobasePath,
        t,
        t('Select 1C platform for Designer launch'),
        options
    );
    if (!resolvedPlatform) {
        return;
    }

    const { platform: selectedPlatform, persistSelection } = resolvedPlatform;
    if (!fs.existsSync(selectedPlatform.clientExePath)) {
        throw new Error(t('1C:Enterprise client file not found at path: {0}', selectedPlatform.clientExePath));
    }

    const designerExePath = resolveOneCDesignerExePath(selectedPlatform.clientExePath);
    if (!designerExePath || !fs.existsSync(designerExePath)) {
        throw new Error(t('1C Designer executable was not found next to client path: {0}', selectedPlatform.clientExePath));
    }

    const output = getInfobaseManagerOutputChannel();
    await launchOneCDetached(
        designerExePath,
        [
            'DESIGNER',
            '/IBConnectionString',
            buildInfobaseConnectionArgument(infobase.infobasePath, { trailingSemicolon: true, commandLine: true })
        ],
        output,
        t,
        infobase.infobasePath
    );
    await updateManagedInfobaseMetadata(context, infobase.infobasePath, {
        displayName: infobase.launcherName || infobase.displayName,
        lastLaunchAt: new Date().toISOString(),
        lastLaunchKind: 'designer',
        preferredPlatformClientExePath: persistSelection
            ? await resolvePreferredPlatformMetadataPatchValue(selectedPlatform.clientExePath)
            : undefined
    });
}

export async function revealInfobaseInOs(infobase: ManagedInfobaseRecord): Promise<void> {
    const fileInfobasePath = getFileInfobaseDirectory(infobase.infobasePath);
    if (!fileInfobasePath) {
        throw new Error('Open folder is available only for file-based infobases.');
    }

    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(fileInfobasePath));
}

export async function showInfobaseLogsInteractive(
    infobase: ManagedInfobaseRecord
): Promise<void> {
    if (infobase.logTargets.length === 0) {
        throw new Error('No log targets are known for this infobase yet.');
    }

    const selectedTarget = await kotUi.showQuickPick(
        infobase.logTargets.map(target => ({
            label: target.label,
            description: target.targetPath,
            detail: target.description,
            target
        })),
        {
            title: `Logs for "${infobase.displayName}"`,
            ignoreFocusOut: true
        }
    );
    if (!selectedTarget) {
        return;
    }

    if (selectedTarget.target.kind === 'file' && selectedTarget.target.exists) {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(selectedTarget.target.targetPath));
        await vscode.window.showTextDocument(document, { preview: false });
        return;
    }

    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(selectedTarget.target.targetPath));
}

export async function pickManagedInfobasePath(
    context: vscode.ExtensionContext,
    t: Translator,
    options?: ManagedInfobaseSelectionOptions
): Promise<string | null | undefined> {
    const allowBuildOnly = options?.allowBuildOnly !== false;
    const allowCreateNew = options?.allowCreateNew === true;
    const preferredInfobasePath = (options?.preferredInfobasePath || '').trim();
    const allowedKinds = new Set<ManagedInfobaseKind>(
        (options?.allowedKinds && options.allowedKinds.length > 0)
            ? options.allowedKinds
            : ['file', 'server', 'web']
    );
    const allowsFileInfobases = allowedKinds.has('file');
    const records = (await collectManagedInfobases(context, null, 'picker'))
        .filter(record => allowedKinds.has(record.infobaseKind))
        .filter(record => !record.hidden);

    const quickPickItems: Array<vscode.QuickPickItem & {
        actionKey: 'none' | 'manual' | 'managed' | 'create' | 'manager';
        infobasePath?: string;
    }> = [];

    if (allowBuildOnly) {
        quickPickItems.push({
            label: t('Build only (do not install to infobase)'),
            detail: t('Generate .cfe and stop after build.'),
            actionKey: 'none'
        });
    }

    quickPickItems.push({
        label: t('Open Infobase Manager'),
        detail: t('Manage infobases, launcher registration, DT restore/export, and configuration updates in one panel.'),
        actionKey: 'manager'
    });

    if (allowCreateNew && allowsFileInfobases) {
        quickPickItems.push({
            label: t('Create new infobase'),
            detail: launcherAvailable() && launcherSettings().registration === 'always' ? t('Choose a folder, create a new file infobase, and register it in the 1C launcher.')
                : t('Choose a folder for the new file infobase.'),
            actionKey: 'create'
        });
    }

    if (allowsFileInfobases) {
        quickPickItems.push({
            label: t('Choose infobase folder manually'),
            detail: t('Select an existing file infobase directory from disk.'),
            actionKey: 'manual'
        });
    }

    if (
        preferredInfobasePath
        && allowedKinds.has(getInfobaseKind(preferredInfobasePath))
        && (!isFileInfobaseReference(preferredInfobasePath)
            || !isHostAccessibleFileInfobasePath(preferredInfobasePath)
            || fs.existsSync(preferredInfobasePath))
    ) {
        quickPickItems.push({
            label: t('Use selected snapshot infobase'),
            detail: getInfobaseLocationLabel(preferredInfobasePath),
            actionKey: 'managed',
            infobasePath: normalizeInfobaseReferenceValue(preferredInfobasePath)
        });
    }

    for (const record of records) {
        quickPickItems.push({
            label: record.displayName,
            detail: `${t('Kind')}: ${record.infobaseKind} | ${record.locationLabel}`,
            actionKey: 'managed',
            infobasePath: record.infobasePath
        });
    }

    const selection = await kotUi.showQuickPick(quickPickItems, {
        placeHolder: options?.placeHolder || t('Choose target infobase'),
        matchOnDetail: true,
        ignoreFocusOut: true
    });
    if (!selection) {
        return undefined;
    }

    if (selection.actionKey === 'none') {
        return null;
    }

    if (selection.actionKey === 'manager') {
        await vscode.commands.executeCommand('kotTestToolkit.openInfobaseManager');
        return undefined;
    }

    if (selection.actionKey === 'create') {
        return createInfobaseInteractive(context);
    }

    if (selection.actionKey === 'managed' && selection.infobasePath) {
        return selection.infobasePath;
    }

    const selectedDirectory = await kotUi.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        title: t('Choose infobase folder'),
        openLabel: t('Use this folder')
    });
    if (!selectedDirectory || selectedDirectory.length === 0) {
        return undefined;
    }

    const selectedInfobasePath = path.resolve(selectedDirectory[0].fsPath);
    await rememberManualInfobase(context, selectedInfobasePath, null);
    return selectedInfobasePath;
}
