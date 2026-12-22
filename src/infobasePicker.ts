import { launcherAvailable, launcherEnabled, launcherVisibleIn } from './infobaseMode';
import { hasKotInteraction, kotWindow } from './kotInteraction';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { Translator } from './localization';
import {
    buildInfobaseConnectionArgument,
    parseInfobaseConnectionString,
    replaceFileInfobasePath,
    describeInfobaseConnection,
    normalizeInfobaseConnectionIdentity,
    normalizeInfobaseReference,
    type OneCInfobaseConnection
} from './oneCInfobaseConnection';

const kotUi = kotWindow?.(vscode.window) ?? vscode.window;

export interface LauncherInfobaseInfo {
    name: string;
    infobasePath: string;
    connectionKind: OneCInfobaseConnection['kind'];
    connectionString: string;
    locationLabel: string;
    sourceFilePath: string;
}

export interface RegisterLauncherInfobaseResult {
    status: 'added' | 'alreadyExists' | 'unsupported';
    registeredName: string | null;
    sourceFilePath: string | null;
}

export interface UnregisterLauncherInfobaseResult {
    status: 'removed' | 'notFound' | 'unsupported';
    removedFromFilePaths: string[];
}

export interface UpdateLauncherInfobaseResult {
    status: 'updated' | 'notFound' | 'unsupported';
    updatedFilePaths: string[];
    registeredName: string | null;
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

function splitV8iSections(content: string): string[] {
    return content
        .replace(/^\uFEFF/, '')
        .split(/\r?\n(?=\[)/g)
        .filter(section => section.trim().length > 0);
}

function parseV8iInfobaseEntries(content: string, sourceFilePath: string): LauncherInfobaseInfo[] {
    const entries: LauncherInfobaseInfo[] = [];
    const sections = splitV8iSections(content);

    for (const sectionBlock of sections) {
        const headerMatch = sectionBlock.match(/^\s*\[([^\]]+)\]/m);
        if (!headerMatch) {
            continue;
        }

        const sectionName = headerMatch[1].trim();
        if (!sectionName) {
            continue;
        }

        const connectMatch = sectionBlock.match(/^\s*Connect\s*=\s*(.+)$/im);
        if (!connectMatch) {
            continue;
        }

        const connectionString = connectMatch[1].trim();
        const connection = parseInfobaseConnectionString(connectionString);
        if (!connection) { continue; }
        const infobasePath = normalizeInfobaseReference(connectionString);
        if (!infobasePath.trim()) {
            continue;
        }

        entries.push({
            name: sectionName,
            infobasePath,
            connectionKind: connection.kind,
            connectionString: buildInfobaseConnectionArgument(connection, { trailingSemicolon: true }),
            locationLabel: describeInfobaseConnection(connection),
            sourceFilePath
        });
    }

    return entries;
}

function parseNumericSettingFromSection(sectionBlock: string, key: string): number | null {
    const match = new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'im').exec(sectionBlock);
    if (!match?.[1]) {
        return null;
    }

    const parsed = Number(match[1].trim().replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : null;
}

function computeNextLauncherOrder(content: string): number {
    const sections = splitV8iSections(content);
    let maxOrder = 0;
    for (const section of sections) {
        const orderInList = parseNumericSettingFromSection(section, 'OrderInList');
        const orderInTree = parseNumericSettingFromSection(section, 'OrderInTree');
        const sectionMax = Math.max(orderInList ?? 0, orderInTree ?? 0);
        if (sectionMax > maxOrder) {
            maxOrder = sectionMax;
        }
    }

    if (maxOrder <= 0) {
        return 16384;
    }

    return Math.ceil(maxOrder / 256) * 256 + 256;
}

function buildLauncherInfobaseSection(sectionName: string, infobaseReference: string, order: number, newline: string): string {
    const normalizedOrder = Number.isFinite(order) && order > 0
        ? Math.floor(order)
        : 16384;

    return [
        `[${sectionName}]`,
        `Connect=${buildInfobaseConnectionArgument(infobaseReference, { trailingSemicolon: true })}`,
        `ID=${randomUUID()}`,
        `OrderInList=${normalizedOrder}`,
        'Folder=/',
        `OrderInTree=${normalizedOrder}`,
        'External=0',
        'ClientConnectionSpeed=Normal',
        'App=Auto',
        'WA=1',
        'Version=8.3',
        'DisableLocalSpeechToText=0'
    ].join(newline);
}

function detectPreferredNewline(content: string): string {
    return content.includes('\r\n') ? '\r\n' : '\n';
}

function bufferEndsWithNewline(buffer: Buffer): boolean {
    if (buffer.length === 0) {
        return false;
    }
    return buffer[buffer.length - 1] === 0x0a;
}

function bufferHasUtf8Bom(buffer: Buffer): boolean {
    return buffer.length >= 3
        && buffer[0] === 0xef
        && buffer[1] === 0xbb
        && buffer[2] === 0xbf;
}

function getLauncherInfobaseFileCandidates(): string[] {
    if (process.platform !== 'win32') {
        return [];
    }

    const roamingCandidates = [
        process.env.APPDATA || '',
        process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : '',
        path.join(os.homedir(), 'AppData', 'Roaming')
    ].map(candidate => candidate.trim()).filter(candidate => candidate.length > 0);
    const dedupedRoamingCandidates = Array.from(new Set(roamingCandidates.map(candidate => path.resolve(candidate))));

    const candidateFiles: string[] = [];
    for (const roamingPath of dedupedRoamingCandidates) {
        candidateFiles.push(path.join(roamingPath, '1C', '1CEStart', 'ibases.v8i'));
        candidateFiles.push(path.join(roamingPath, '1C', '1cv8', 'ibases.v8i'));
    }

    return Array.from(new Set(candidateFiles.map(candidate => path.resolve(candidate))));
}

function collectV8iSectionNames(content: string): string[] {
    return content
        .replace(/^\uFEFF/, '')
        .split(/\r?\n/)
        .map(line => {
            const match = line.match(/^\s*\[([^\]]+)\]\s*$/);
            return match?.[1]?.trim() || '';
        })
        .filter(name => name.length > 0);
}

function buildUniqueLauncherInfobaseName(preferredName: string, existingNames: Iterable<string>): string {
    const trimmedPreferredName = preferredName
        .replace(/[\r\n]+/g, ' ')
        .replace(/[\[\]]+/g, ' ')
        .trim();
    const baseName = trimmedPreferredName || 'KOT Infobase';
    const usedNames = new Set<string>();
    for (const existingName of existingNames) {
        const normalized = existingName.trim().toLowerCase();
        if (normalized) {
            usedNames.add(normalized);
        }
    }

    if (!usedNames.has(baseName.toLowerCase())) {
        return baseName;
    }

    let suffix = 2;
    while (true) {
        const candidate = `${baseName} (${suffix})`;
        if (!usedNames.has(candidate.toLowerCase())) {
            return candidate;
        }
        suffix += 1;
    }
}

function rewriteLauncherSectionHeader(sectionBlock: string, nextSectionName: string): string {
    return sectionBlock.replace(/^([ \t]*)\[[^\]]+\]([ \t]*)(?=\r?$)/m,
        (_header, before, after) => before + '[' + nextSectionName + ']' + after);
}

function rewriteLauncherSectionConnect(sectionBlock: string, filePath: string): string {
    return sectionBlock.replace(/^([ \t]*Connect[ \t]*=[ \t]*)([^\r\n]+)/im,
        (_line, prefix, connection) => prefix + replaceFileInfobasePath(connection, filePath));
}

export async function discoverLauncherInfobases(): Promise<LauncherInfobaseInfo[]> {
    return readLauncherList(false);
}

// The temporary launcher list is kept out of agent-routed prompts and the shared snapshot.
export async function pickLauncherEntries(t: Translator, options?: {
    personal: ReadonlySet<string>;
    restore?: (path: string) => boolean;
}): Promise<LauncherInfobaseInfo[]> {
    if (hasKotInteraction()) { return []; }
    const allEntries = await readLauncherList(true);
    if (!allEntries.length) {
        void vscode.window.showInformationMessage(options?.restore ? t('No excluded launcher entries.') : t('No launcher entries found.'));
        return [];
    }
    const entries = options?.restore
        ? allEntries.filter(entry => options.restore!(entry.infobasePath))
        : allEntries.filter(entry => !options?.personal.has(normalizeInfobaseConnectionIdentity(entry.infobasePath)));
    if (!entries.length) {
        void vscode.window.showInformationMessage(options?.restore ? t('No excluded launcher entries.') : t('All 1C launcher infobases are already in KOT.'));
        return [];
    }
    const selected = await vscode.window.showQuickPick(entries.map(entry => ({
        label: entry.name, description: entry.locationLabel, entry
    })), { title: options?.restore ? t('Restore excluded infobases…') : t('Add selected infobases from 1C'), canPickMany: true, ignoreFocusOut: true, matchOnDescription: true,
        placeHolder: t('Search by name, path or server') });
    return selected?.map(item => item.entry) ?? [];
}

async function readLauncherList(explicitImport: boolean): Promise<LauncherInfobaseInfo[]> {
    const permitted = explicitImport ? launcherAvailable : launcherEnabled;
    if (!permitted()) { return []; }
    const candidateFiles = getLauncherInfobaseFileCandidates();
    if (candidateFiles.length === 0) {
        return [];
    }
    const dedupe = new Map<string, LauncherInfobaseInfo>();

    for (const candidateFilePath of candidateFiles) {
        if (!(await pathExists(candidateFilePath))) {
            continue;
        }

        let content = '';
        try {
            if (!permitted()) { return []; }
            content = await readUtf8File(candidateFilePath);
        } catch {
            continue;
        }

        for (const entry of parseV8iInfobaseEntries(content, candidateFilePath)) {
            const key = normalizeInfobaseConnectionIdentity(entry.infobasePath);
            if (!dedupe.has(key)) {
                dedupe.set(key, entry);
            }
        }
    }

    if (!permitted()) { return []; }
    const entries = Array.from(dedupe.values());
    entries.sort((left, right) => {
        const byName = left.name.localeCompare(right.name, undefined, { sensitivity: 'base' });
        if (byName !== 0) {
            return byName;
        }
        return left.infobasePath.localeCompare(right.infobasePath, undefined, { sensitivity: 'base' });
    });
    return entries;
}

export async function resolveLauncherInfobaseNameByPath(infobasePath: string): Promise<string | null> {
    const trimmedPath = infobasePath.trim();
    if (!trimmedPath) {
        return null;
    }

    const normalizedTargetPath = normalizeInfobaseConnectionIdentity(trimmedPath);
    const entries = await discoverLauncherInfobases();
    const matchedEntry = entries.find(entry => normalizeInfobaseConnectionIdentity(entry.infobasePath) === normalizedTargetPath);
    return matchedEntry?.name || null;
}

export async function registerInfobaseInLauncher(
    infobasePath: string,
    preferredName: string,
    permission?: 'confirmed' | 'agent'
): Promise<RegisterLauncherInfobaseResult> {
    const permitted = permission === 'confirmed' ? launcherAvailable : permission === 'agent' ? () => launcherVisibleIn('agent') : launcherEnabled;
    const candidateFiles = permitted() ? getLauncherInfobaseFileCandidates() : [];
    if (candidateFiles.length === 0) {
        return {
            status: 'unsupported',
            registeredName: null,
            sourceFilePath: null
        };
    }

    const normalizedTargetPath = normalizeInfobaseConnectionIdentity(infobasePath);
    const existingEntries = await readLauncherList(permission === 'confirmed');
    const existingEntry = existingEntries.find(entry => normalizeInfobaseConnectionIdentity(entry.infobasePath) === normalizedTargetPath);
    const preferredExistingName = existingEntry?.name?.trim() || preferredName;
    let firstTouchedFilePath: string | null = existingEntry?.sourceFilePath || null;
    let registeredName: string | null = existingEntry?.name || null;
    let updatedFilesCount = 0;

    for (const candidateFilePath of candidateFiles) {
        if (!permitted()) { break; }
        await fs.promises.mkdir(path.dirname(candidateFilePath), { recursive: true });

        let existingBuffer = Buffer.alloc(0);
        let existingContent = '';
        try {
            existingBuffer = await fs.promises.readFile(candidateFilePath);
            existingContent = existingBuffer.toString('utf8');
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
        }

        const fileEntries = parseV8iInfobaseEntries(existingContent, candidateFilePath);
        const alreadyPresentInThisFile = fileEntries.some(entry =>
            normalizeInfobaseConnectionIdentity(entry.infobasePath) === normalizedTargetPath
        );
        if (alreadyPresentInThisFile) {
            if (!firstTouchedFilePath) {
                firstTouchedFilePath = candidateFilePath;
            }
            continue;
        }

        const sectionName = buildUniqueLauncherInfobaseName(preferredExistingName, collectV8iSectionNames(existingContent));
        const newline = detectPreferredNewline(existingContent);
        const sectionText = buildLauncherInfobaseSection(
            sectionName,
            infobasePath,
            computeNextLauncherOrder(existingContent),
            newline
        );
        const appendText = existingBuffer.length > 0
            ? `${bufferEndsWithNewline(existingBuffer) ? newline : `${newline}${newline}`}${sectionText}${newline}`
            : `${sectionText}${newline}`;
        if (!permitted()) { break; }
        await fs.promises.writeFile(candidateFilePath, Buffer.concat([
            existingBuffer,
            Buffer.from(appendText, 'utf8')
        ]));

        updatedFilesCount += 1;
        if (!firstTouchedFilePath) {
            firstTouchedFilePath = candidateFilePath;
        }
        if (!registeredName) {
            registeredName = sectionName;
        }
    }

    return {
        status: updatedFilesCount > 0 ? 'added' : 'alreadyExists',
        registeredName: registeredName || preferredExistingName || null,
        sourceFilePath: firstTouchedFilePath
    };
}

export async function unregisterInfobaseFromLauncher(
    infobasePath: string
): Promise<UnregisterLauncherInfobaseResult> {
    return unregisterInfobasesFromLauncher([infobasePath]);
}

export async function unregisterInfobasesFromLauncher(
    paths: readonly string[], confirmedOnce = false
): Promise<UnregisterLauncherInfobaseResult> {
    const permitted = confirmedOnce ? launcherAvailable : launcherEnabled;
    const candidateFiles = permitted() ? getLauncherInfobaseFileCandidates() : [];
    if (candidateFiles.length === 0) {
        return {
            status: 'unsupported',
            removedFromFilePaths: []
        };
    }

    const targets = new Set(paths.map(value => normalizeInfobaseConnectionIdentity(value)));
    const removedFromFilePaths: string[] = [];

    for (const candidateFilePath of candidateFiles) {
        if (!permitted()) { break; }
        let existingBuffer: Buffer;
        try {
            existingBuffer = await fs.promises.readFile(candidateFilePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
            throw error;
        }
        const existingContent = existingBuffer.toString('utf8');
        const sections = existingContent.replace(/^\uFEFF/, '').split(/(?=^\[)/m);
        const keptSections = sections.filter(block => !parseV8iInfobaseEntries(block, candidateFilePath)
            .some(entry => targets.has(normalizeInfobaseConnectionIdentity(entry.infobasePath))));
        if (keptSections.length === sections.length) { continue; }
        const rewritten = (bufferHasUtf8Bom(existingBuffer) ? '\uFEFF' : '') + keptSections.join('');
        if (!permitted()) { break; }
        await backupLauncherFile(candidateFilePath, existingBuffer);
        if (await replaceLauncherFile(candidateFilePath, Buffer.from(rewritten, 'utf8'), permitted)) {
            removedFromFilePaths.push(candidateFilePath);
        }
    }

    return {
        status: removedFromFilePaths.length > 0 ? 'removed' : 'notFound',
        removedFromFilePaths
    };
}

async function backupLauncherFile(file: string, original: Buffer): Promise<void> {
    await fs.promises.writeFile(file + '.' + randomUUID() + '.bak', original, { flag: 'wx', mode: 0o600 });
}

async function replaceLauncherFile(file: string, next: Buffer, permitted: () => boolean): Promise<boolean> {
    if (!permitted()) { return false; }
    const temp = file + '.' + randomUUID() + '.tmp';
    await fs.promises.writeFile(temp, next, { flag: 'wx', mode: 0o600 });
    try {
        if (!permitted()) { return false; }
        await fs.promises.rename(temp, file);
        return true;
    } finally {
        await fs.promises.rm(temp, { force: true });
    }
}

interface LauncherUpdateOptions {
    nextInfobasePath?: string | null;
    preferredName?: string | null;
    confirmedOnce?: boolean;
    translate?: Translator;
}

export async function updateInfobaseInLauncher(
    infobasePath: string, options?: LauncherUpdateOptions
): Promise<UpdateLauncherInfobaseResult> {
    const apply = await prepareLauncherUpdate(infobasePath, options);
    return apply();
}

// Check every launcher list and back it up before the caller moves a directory.
export async function prepareLauncherUpdate(
    infobasePath: string, options?: LauncherUpdateOptions
): Promise<() => Promise<UpdateLauncherInfobaseResult>> {
    const t = options?.translate ?? ((message: string) => message);
    const permitted = options?.confirmedOnce ? launcherAvailable : launcherEnabled;
    const candidateFiles = permitted() ? getLauncherInfobaseFileCandidates() : [];
    if (candidateFiles.length === 0) {
        return async () => ({ status: 'unsupported', updatedFilePaths: [], registeredName: null });
    }

    const normalizedTargetPath = normalizeInfobaseConnectionIdentity(infobasePath);
    const shouldRewriteConnect = Boolean(options?.nextInfobasePath?.trim());
    const nextInfobasePath = shouldRewriteConnect
        ? normalizeInfobaseReference(options!.nextInfobasePath!.trim())
        : normalizeInfobaseReference(infobasePath);
    const destination = shouldRewriteConnect ? normalizeInfobaseConnectionIdentity(nextInfobasePath) : null;
    const changes: { file: string; original: Buffer; next: Buffer }[] = [];
    const assertPermitted = () => {
        if (!permitted()) { throw new Error(t('1C launcher integration is disabled.')); }
    };
    let registeredName: string | null = null;

    for (const candidateFilePath of candidateFiles) {
        assertPermitted();
        let existingBuffer: Buffer;
        try {
            existingBuffer = await fs.promises.readFile(candidateFilePath);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') { continue; }
            throw error;
        }
        const existingContent = existingBuffer.toString('utf8');
        const sections = existingContent.replace(/^\uFEFF/, '').split(/(?=^\[)/m);
        if (sections.length === 0) {
            continue;
        }

        const matchingIndices: number[] = [];
        for (let index = 0; index < sections.length; index += 1) {
            const parsedEntries = parseV8iInfobaseEntries(sections[index], candidateFilePath);
            if (destination && destination !== normalizedTargetPath
                && parsedEntries.some(entry => normalizeInfobaseConnectionIdentity(entry.infobasePath) === destination)) {
                throw new Error(t('The target folder is already registered in the 1C launcher. Choose another folder or use the existing entry.'));
            }
            if (parsedEntries.some(entry => normalizeInfobaseConnectionIdentity(entry.infobasePath) === normalizedTargetPath)) {
                matchingIndices.push(index);
            }
        }

        if (matchingIndices.length === 0) {
            continue;
        }

        const usedSectionNames = sections
            .filter((_, index) => !matchingIndices.includes(index))
            .flatMap(block => collectV8iSectionNames(block));
        let nextRegisteredName = options?.preferredName?.trim() || null;

        for (const index of matchingIndices) {
            let nextSection = sections[index];
            if (nextRegisteredName) {
                nextRegisteredName = buildUniqueLauncherInfobaseName(nextRegisteredName, usedSectionNames);
                nextSection = rewriteLauncherSectionHeader(nextSection, nextRegisteredName);
                usedSectionNames.push(nextRegisteredName);
            } else if (!registeredName) {
                const headerMatch = nextSection.match(/^\s*\[([^\]]+)\]/m);
                registeredName = headerMatch?.[1]?.trim() || registeredName;
            }

            if (shouldRewriteConnect) {
                nextSection = rewriteLauncherSectionConnect(nextSection, nextInfobasePath);
            }
            sections[index] = nextSection;
        }

        if (nextRegisteredName) {
            registeredName = nextRegisteredName;
        }

        const rewrittenContent = `${bufferHasUtf8Bom(existingBuffer) ? '\uFEFF' : ''}${sections.join('')}`;
        changes.push({ file: candidateFilePath, original: existingBuffer, next: Buffer.from(rewrittenContent, 'utf8') });
    }

    for (const change of changes) {
        assertPermitted();
        await backupLauncherFile(change.file, change.original);
    }

    return async () => {
        const applied: typeof changes = [];
        const replace = async (file: string, expected: Buffer, next: Buffer) => {
            assertPermitted();
            if (!(await fs.promises.readFile(file)).equals(expected)) {
                throw new Error(t('The 1C launcher list changed during the operation. Refresh the list and try again.'));
            }
            if (!await replaceLauncherFile(file, next, permitted)) {
                throw new Error(t('1C launcher integration is disabled.'));
            }
        };
        try {
            for (const change of changes) {
                await replace(change.file, change.original, change.next);
                applied.push(change);
            }
        } catch (error) {
            // Never overwrite concurrent edits while undoing a partial multi-file update.
            const failed: string[] = [];
            for (const change of applied.reverse()) {
                try { await replace(change.file, change.next, change.original); }
                catch { failed.push(change.file); }
            }
            if (failed.length) {
                throw new Error(t('Could not restore all launcher lists. Check the .bak copies next to these files: {0}', failed.join(', ')));
            }
            throw error;
        }
        return { status: changes.length ? 'updated' : 'notFound', updatedFilePaths: changes.map(item => item.file), registeredName };
    };
}

export async function pickTargetInfobasePath(
    t: Translator,
    options?: { allowBuildOnly?: boolean; placeHolder?: string; preferredInfobasePath?: string | null }
): Promise<string | null | undefined> {
    const launcherEntries = !hasKotInteraction() && launcherVisibleIn('picker') ? await discoverLauncherInfobases() : [];
    const allowBuildOnly = options?.allowBuildOnly !== false;
    const preferredInfobasePath = (options?.preferredInfobasePath || '').trim();
    const quickPickItems: Array<vscode.QuickPickItem & { kindKey: 'none' | 'manual' | 'launcher'; infobasePath?: string }> = [
        {
            label: t('Enter infobase path manually'),
            detail: t('Specify a File-based infobase directory path.'),
            kindKey: 'manual'
        },
        ...launcherEntries.map(entry => ({
            label: entry.name,
            detail: `${t('Kind')}: ${entry.connectionKind} | ${entry.locationLabel}`,
            kindKey: 'launcher' as const,
            infobasePath: entry.infobasePath
        }))
    ];
    if (preferredInfobasePath && fs.existsSync(preferredInfobasePath)) {
        quickPickItems.unshift({
            label: t('Use selected snapshot infobase'),
            detail: preferredInfobasePath,
            kindKey: 'launcher',
            infobasePath: preferredInfobasePath
        });
    }
    if (allowBuildOnly) {
        quickPickItems.unshift({
            label: t('Build only (do not install to infobase)'),
            detail: t('Generate .cfe and stop after build.'),
            kindKey: 'none'
        });
    }

    const selection = await kotUi.showQuickPick(quickPickItems, {
        placeHolder: options?.placeHolder || t('Choose target infobase for immediate extension install'),
        matchOnDetail: true,
        ignoreFocusOut: true
    });
    if (!selection) {
        return undefined;
    }

    if (selection.kindKey === 'none') {
        return null;
    }

    if (selection.kindKey === 'launcher' && selection.infobasePath) {
        return selection.infobasePath;
    }

    const manualPath = await kotUi.showInputBox({
        title: t('Enter target infobase path'),
        placeHolder: t('Example: C:\\\\Bases\\\\SalesBase'),
        ignoreFocusOut: true,
        validateInput: value => {
            const trimmed = value.trim();
            if (!trimmed) {
                return t('Infobase path cannot be empty.');
            }
            if (!fs.existsSync(trimmed)) {
                return t('Path does not exist: {0}', trimmed);
            }
            return null;
        }
    });
    if (!manualPath) {
        return undefined;
    }

    return path.resolve(manualPath.trim());
}
