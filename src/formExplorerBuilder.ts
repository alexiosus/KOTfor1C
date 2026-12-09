import { kotWorkspace, kotWindow, assertKotPath } from './kotInteraction';
import * as cp from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { getTranslator } from './localization';
import {
    getFormExplorerConfigurationSourceDirectory,
    getFormExplorerGeneratedArtifactsDirectory,
    getFormExplorerSnapshotPath
} from './formExplorerPaths';
import { buildFileInfobaseConnectionArgument } from './oneCInfobaseConnection';
import { resolveOneCDesignerExePath } from './oneCPlatform';
import { formatProcessCommandForDisplay } from './processCommandDisplay';

const workspaceSettings = kotWorkspace?.(vscode.workspace) ?? vscode.workspace;

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

const OUTPUT_CHANNEL_NAME = 'KOT Form Explorer Build';
const BUILDER_INFOBASE_DIRECTORY_NAME = 'builder-infobase';
const DEFAULT_SETTINGS_FILE_NAME = 'adapter-settings.json';
const DEFAULT_MODE_STATE_FILE_NAME = 'adapter-mode.txt';
const DEFAULT_MODE_REQUEST_FILE_NAME = 'adapter-mode-request.txt';
const DEFAULT_REQUEST_CONTEXT_FILE_NAME = 'adapter-request-context.json';
const DEFAULT_HOTKEY_PRESET_KEY = 'ctrlShiftF12';
const DEFAULT_AUTO_SNAPSHOT_INTERVAL_SECONDS = 5;
const FORM_EXPLORER_BUILDER_CACHE_SCHEMA_VERSION = 3;

interface BuilderCacheState {
    schemaVersion: number;
    configurationSourceDirectory: string;
    configurationTreeHash: string;
    oneCClientExePath: string;
}

export interface FormExplorerBuilderPaths {
    configurationSourceDirectory: string;
    generatedArtifactsDirectory: string;
    snapshotPath: string | null;
    builderInfobaseDirectory: string;
    builderCacheStatePath: string;
    settingsFilePath: string;
    modeFilePath: string;
    modeRequestFilePath: string;
    requestContextFilePath: string;
    logsDirectory: string;
}

export interface EnsureFormExplorerBuilderResult {
    builderInfobaseDirectory: string;
    reusedExistingBuilder: boolean;
    createdOrRebuiltBuilder: boolean;
}

let outputChannel: vscode.OutputChannel | null = null;
const activeEnsureOperations = new Map<string, Promise<EnsureFormExplorerBuilderResult>>();

function getOutputChannel(): vscode.OutputChannel {
    if (!outputChannel) {
        outputChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
    }

    return outputChannel;
}

async function ensureDirectory(directoryPath: string): Promise<void> {
    await fs.promises.mkdir(directoryPath, { recursive: true });
}

async function recreateDirectory(directoryPath: string): Promise<void> {
    await fs.promises.rm(directoryPath, { recursive: true, force: true });
    await ensureDirectory(directoryPath);
}

async function writeTextFile(filePath: string, content: string): Promise<void> {
    await ensureDirectory(path.dirname(filePath));
    await fs.promises.writeFile(filePath, content, 'utf8');
}

async function pathExists(targetPath: string): Promise<boolean> {
    try {
        await fs.promises.access(targetPath, fs.constants.F_OK);
        return true;
    } catch {
        return false;
    }
}

async function readUtf8File(filePath: string): Promise<string> {
    return fs.promises.readFile(filePath, 'utf8');
}

async function readJsonFile<T>(filePath: string): Promise<T | null> {
    if (!(await pathExists(filePath))) {
        return null;
    }

    try {
        return JSON.parse(await readUtf8File(filePath)) as T;
    } catch {
        return null;
    }
}

async function hashFileContents(filePath: string): Promise<string> {
    const contents = await fs.promises.readFile(filePath);
    return crypto.createHash('sha256').update(contents).digest('hex');
}

async function collectFilesRecursively(rootDirectory: string): Promise<string[]> {
    const results: string[] = [];

    const walk = async (currentDirectory: string): Promise<void> => {
        const entries = await fs.promises.readdir(currentDirectory, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') {
                continue;
            }

            const absolutePath = path.join(currentDirectory, entry.name);
            if (entry.isDirectory()) {
                await walk(absolutePath);
                continue;
            }

            if (entry.isFile()) {
                results.push(absolutePath);
            }
        }
    };

    await walk(rootDirectory);
    results.sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' }));
    return results;
}

async function hashDirectoryContents(rootDirectory: string): Promise<string> {
    const hash = crypto.createHash('sha256');
    hash.update(`root:${path.resolve(rootDirectory)}\n`);

    const files = await collectFilesRecursively(rootDirectory);
    for (const absolutePath of files) {
        const relativePath = path.relative(rootDirectory, absolutePath).split(path.sep).join('/');
        hash.update(`file:${relativePath}\n`);
        hash.update(await fs.promises.readFile(absolutePath));
        hash.update('\n');
    }

    return hash.digest('hex');
}

async function getBuilderCacheState(
    configurationSourceDirectory: string,
    oneCClientExePath: string
): Promise<BuilderCacheState> {
    return {
        schemaVersion: FORM_EXPLORER_BUILDER_CACHE_SCHEMA_VERSION,
        configurationSourceDirectory: path.resolve(configurationSourceDirectory),
        configurationTreeHash: await hashDirectoryContents(configurationSourceDirectory),
        oneCClientExePath: path.resolve(oneCClientExePath)
    };
}

function isSameBuilderCacheState(expected: BuilderCacheState, actual: BuilderCacheState | null): boolean {
    if (!actual) {
        return false;
    }

    return expected.schemaVersion === actual.schemaVersion
        && expected.configurationSourceDirectory === actual.configurationSourceDirectory
        && expected.configurationTreeHash === actual.configurationTreeHash
        && expected.oneCClientExePath === actual.oneCClientExePath;
}

function shouldSkipBuilderWarmup(): boolean {
    const formExplorerConfiguration = workspaceSettings.getConfiguration('kotTestToolkit.formExplorer');
    const buildCommandTemplate = (formExplorerConfiguration.get<string>('extensionBuildCommandTemplate') || '').trim();
    return buildCommandTemplate.length > 0;
}

function getOutputTail(output: string, maxLength: number = 4000): string {
    if (!output) {
        return '';
    }

    return output.length <= maxLength ? output.trim() : output.slice(-maxLength).trim();
}

async function run1CCommand(
    exePath: string,
    args: string[],
    cwd: string,
    stepTitle: string,
    outFilePath: string,
    channel: vscode.OutputChannel,
    t: Awaited<ReturnType<typeof getTranslator>>
): Promise<void> {
    const effectiveArgs = [...args, '/Out', outFilePath];
    channel.appendLine(t('Form Explorer build step: {0}', stepTitle));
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
                    // Ignore log read failures and fall back to process output.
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

async function initializeAdapterRuntimeFiles(pathsInfo: FormExplorerBuilderPaths): Promise<void> {
    const { settingsFilePath, modeFilePath, modeRequestFilePath, requestContextFilePath, snapshotPath } = pathsInfo;

    if (!(await pathExists(settingsFilePath))) {
        await writeTextFile(settingsFilePath, `${JSON.stringify({
            snapshotPath: snapshotPath || '',
            hotkeyPreset: DEFAULT_HOTKEY_PRESET_KEY,
            autoSnapshotEnabled: false,
            autoSnapshotIntervalSeconds: DEFAULT_AUTO_SNAPSHOT_INTERVAL_SECONDS
        }, null, 2)}\n`);
    }

    if (!(await pathExists(modeFilePath))) {
        await writeTextFile(modeFilePath, 'manual\n');
    }

    if (!(await pathExists(modeRequestFilePath))) {
        await writeTextFile(modeRequestFilePath, '\n');
    }

    if (!(await pathExists(requestContextFilePath))) {
        await writeTextFile(requestContextFilePath, '{}\n');
    }
}

export function getFormExplorerBuilderPaths(): FormExplorerBuilderPaths | null {
    const configurationSourceDirectory = getFormExplorerConfigurationSourceDirectory();
    const generatedArtifactsDirectory = getFormExplorerGeneratedArtifactsDirectory();
    if (!configurationSourceDirectory || !generatedArtifactsDirectory) {
        return null;
    }

    return {
        configurationSourceDirectory,
        generatedArtifactsDirectory,
        snapshotPath: getFormExplorerSnapshotPath(),
        builderInfobaseDirectory: path.join(generatedArtifactsDirectory, BUILDER_INFOBASE_DIRECTORY_NAME),
        builderCacheStatePath: path.join(generatedArtifactsDirectory, 'builder-base-state.json'),
        settingsFilePath: path.join(generatedArtifactsDirectory, DEFAULT_SETTINGS_FILE_NAME),
        modeFilePath: path.join(generatedArtifactsDirectory, DEFAULT_MODE_STATE_FILE_NAME),
        modeRequestFilePath: path.join(generatedArtifactsDirectory, DEFAULT_MODE_REQUEST_FILE_NAME),
        requestContextFilePath: path.join(generatedArtifactsDirectory, DEFAULT_REQUEST_CONTEXT_FILE_NAME),
        logsDirectory: path.join(generatedArtifactsDirectory, 'build-logs')
    };
}

export async function initializeFormExplorerRuntimeSidecars(): Promise<void> {
    const builderPaths = getFormExplorerBuilderPaths();
    if (!builderPaths) {
        return;
    }

    await ensureDirectory(builderPaths.generatedArtifactsDirectory);
    await initializeAdapterRuntimeFiles(builderPaths);
}

export async function shouldPrepareFormExplorerBuilderInfobase(oneCClientExePath: string): Promise<boolean> {
    const builderPaths = getFormExplorerBuilderPaths();
    if (!builderPaths) {
        return false;
    }

    if (shouldSkipBuilderWarmup()) {
        return false;
    }

    const configurationXmlPath = path.join(builderPaths.configurationSourceDirectory, 'Configuration.xml');
    if (!(await pathExists(configurationXmlPath))) {
        return false;
    }

    const expectedState = await getBuilderCacheState(builderPaths.configurationSourceDirectory, oneCClientExePath);
    const actualState = await readJsonFile<BuilderCacheState>(builderPaths.builderCacheStatePath);
    return !(await pathExists(builderPaths.builderInfobaseDirectory))
        || !isSameBuilderCacheState(expectedState, actualState);
}

async function ensureBuilderInfobaseCore(
    context: vscode.ExtensionContext,
    builderPaths: FormExplorerBuilderPaths,
    oneCClientExePath: string,
    forceRebuild: boolean,
    channel: vscode.OutputChannel
): Promise<EnsureFormExplorerBuilderResult> {
    const t = await getTranslator(context.extensionUri);
    const designerExePath = resolveOneCDesignerExePath(oneCClientExePath);
    const configurationXmlPath = path.join(builderPaths.configurationSourceDirectory, 'Configuration.xml');

    if (!(await pathExists(oneCClientExePath))) {
        throw new Error(t('1C:Enterprise client file not found at path: {0}', oneCClientExePath));
    }

    if (!(await pathExists(designerExePath))) {
        throw new Error(t('1C:Enterprise Designer file not found at path: {0}', designerExePath));
    }

    if (!(await pathExists(configurationXmlPath))) {
        throw new Error(t('Could not find Configuration.xml in {0}.', builderPaths.configurationSourceDirectory));
    }

    await ensureDirectory(builderPaths.generatedArtifactsDirectory);
    await initializeAdapterRuntimeFiles(builderPaths);

    const expectedState = await getBuilderCacheState(builderPaths.configurationSourceDirectory, oneCClientExePath);
    const actualState = await readJsonFile<BuilderCacheState>(builderPaths.builderCacheStatePath);
    const canReuseBuilder = !forceRebuild
        && (await pathExists(builderPaths.builderInfobaseDirectory))
        && isSameBuilderCacheState(expectedState, actualState);

    if (canReuseBuilder) {
        channel.appendLine(t('Reusing cached builder infobase.'));
        return {
            builderInfobaseDirectory: builderPaths.builderInfobaseDirectory,
            reusedExistingBuilder: true,
            createdOrRebuiltBuilder: false
        };
    }

    channel.appendLine(forceRebuild
        ? t('Rebuilding cached builder infobase after cache failure.')
        : t('Building cached builder infobase.'));

    await recreateDirectory(builderPaths.logsDirectory);
    await fs.promises.rm(builderPaths.builderCacheStatePath, { force: true });
    await recreateDirectory(builderPaths.builderInfobaseDirectory);

    await run1CCommand(
        designerExePath,
        ['CREATEINFOBASE', buildFileInfobaseConnectionArgument(builderPaths.builderInfobaseDirectory, { trailingSemicolon: true, commandLine: true })],
        builderPaths.generatedArtifactsDirectory,
        t('Create builder infobase'),
        path.join(builderPaths.logsDirectory, '01-create-builder-infobase.log'),
        channel,
        t
    );

    await run1CCommand(
        designerExePath,
        [
            'DESIGNER',
            '/DisableStartupDialogs',
            '/DisableStartupMessages',
            '/IBConnectionString',
            buildFileInfobaseConnectionArgument(builderPaths.builderInfobaseDirectory, { commandLine: true }),
            '/LoadConfigFromFiles',
            builderPaths.configurationSourceDirectory,
            '/UpdateDBCfg'
        ],
        builderPaths.generatedArtifactsDirectory,
        t('Load base configuration into builder infobase'),
        path.join(builderPaths.logsDirectory, '02-load-base-configuration.log'),
        channel,
        t
    );

    await writeTextFile(builderPaths.builderCacheStatePath, `${JSON.stringify(expectedState, null, 2)}\n`);
    return {
        builderInfobaseDirectory: builderPaths.builderInfobaseDirectory,
        reusedExistingBuilder: false,
        createdOrRebuiltBuilder: true
    };
}

export async function ensureFormExplorerBuilderInfobaseReady(
    context: vscode.ExtensionContext,
    oneCClientExePath: string,
    options?: {
        showOutputPanel?: boolean;
        showProgressNotification?: boolean;
        progressTitle?: string;
        forceRebuild?: boolean;
    }
): Promise<EnsureFormExplorerBuilderResult> {
    const builderPaths = getFormExplorerBuilderPaths();
    const t = await getTranslator(context.extensionUri);
    if (!builderPaths) {
        throw new Error(
            t('Form Explorer configuration source directory is not configured. Set kotTestToolkit.formExplorer.configurationSourceDirectory.')
        );
    }

    await assertKotPath(builderPaths.configurationSourceDirectory);
    await assertKotPath(builderPaths.generatedArtifactsDirectory, true);
    const operationKey = `${builderPaths.builderInfobaseDirectory}:${builderPaths.configurationSourceDirectory}`;
    const existingOperation = activeEnsureOperations.get(operationKey);
    if (existingOperation) {
        return existingOperation;
    }

    const channel = getOutputChannel();
    if (options?.showOutputPanel) {
        channel.show(true);
    }

    const operation = (async () => {
        const execute = () => ensureBuilderInfobaseCore(
            context,
            builderPaths,
            oneCClientExePath,
            options?.forceRebuild === true,
            channel
        );

        if (!options?.showProgressNotification) {
            return execute();
        }

        return kotUi.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: options.progressTitle || t('Preparing KOT Form Explorer builder infobase...'),
                cancellable: false
            },
            async () => execute()
        );
    })();

    activeEnsureOperations.set(operationKey, operation);
    try {
        return await operation;
    } finally {
        activeEnsureOperations.delete(operationKey);
    }
}

export function getFormExplorerBuilderOutputChannel(): vscode.OutputChannel {
    return getOutputChannel();
}
