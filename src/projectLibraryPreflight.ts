import * as vscode from 'vscode';
import * as path from 'node:path';
import { kotWindow } from './kotInteraction';
import type { JsonValue } from './vanessaLaunchJson';
import { collectLibraryRequirements, findUnavailableLibraries, type LibrarySource } from './projectLibraryRequirements';
import { resolveVanessaLibraryCatalogs } from './projectLibraryRoots';
import { launchLibraryCatalogs } from './standaloneFeatureLaunch';
import type { ProjectDefinitionResolver } from './projectDefinitionResolver';
import type { VanessaControlSession } from './vanessaControlSession';
import type { VanessaManagedRunSettings } from './vanessaControlManagedRun';

const ui = kotWindow?.(vscode.window) ?? vscode.window;

type RegisterLibraryFolders = (folders: readonly string[]) => Promise<boolean>;
type LibraryConfiguration = { roots?: readonly string[]; add?: RegisterLibraryFolders };

export type CheckProjectLibraries = (sources: readonly LibrarySource[], roots?: readonly string[] | (() => Promise<LibraryConfiguration>),
    add?: RegisterLibraryFolders) => Promise<boolean>;

export function createProjectLibraryPreflight(resolver: ProjectDefinitionResolver): CheckProjectLibraries {
    return async (sources, roots, add) => {
        if (!sources.length) { return true; }
        const resource = vscode.Uri.parse(sources[0].uri);
        const view = await resolver.ensureReady(resource);
        const required = await collectLibraryRequirements(sources, view, async uri =>
            Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.parse(uri))).toString('utf8'));
        if (!required.length) { return true; }
        const configuration = typeof roots === 'function' ? await roots() : { roots, add };
        const missing = findUnavailableLibraries(required, configuration.roots);
        const details = [missing.folders.length ? vscode.l10n.t('Library folders missing from this configuration: {0}', missing.folders.join(', ')) : '',
            missing.binaries.length ? vscode.l10n.t('Custom steps with no up-to-date EPF: {0}', missing.binaries.join(', ')) : ''].filter(Boolean);
        if (!details.length) { return true; }
        const proceed = vscode.l10n.t('Continue anyway');
        const cancel = vscode.l10n.t('Cancel');
        const register = vscode.l10n.t('Add missing library folders');
        const choice = configuration.add && missing.folders.length ? [register] : [];
        const selected = await ui.showWarningMessage(details.join('\n'), { modal: true }, proceed, ...choice, cancel);
        if (selected === register && configuration.add) { return configuration.add(missing.folders); }
        return selected === proceed;
    };
}

export async function checkLiveProjectLibraries(check: CheckProjectLibraries, session: VanessaControlSession, source: LibrarySource,
    configured?: VanessaManagedRunSettings): Promise<boolean> {
    const generation = session.snapshot.generation;
    const current = () => session.snapshot.generation === generation;
    const resource = vscode.Uri.parse(source.uri);
    const base = vscode.workspace.getWorkspaceFolder(resource)?.uri.fsPath ?? path.dirname(resource.fsPath);
    return await check([source], async () => {
        const snapshot = session.snapshot.capabilities?.settingsRead?.supported
            ? await session.withSettingsControl(settings => settings.get('КаталогиБиблиотек'), current).catch(() => undefined) : undefined;
        const item = snapshot?.ok ? snapshot.item ?? snapshot.items?.[0] : undefined;
        if (!item || item.current_present === false) {
            const catalogs = configured && launchLibraryCatalogs(JSON.parse(configured.parameters) as JsonValue);
            return { roots: catalogs && configured ? resolveVanessaLibraryCatalogs(catalogs.owner[catalogs.key], configured.basePath) : undefined };
        }
        let value: JsonValue = item.current;
        try { value = JSON.parse(item.current) as JsonValue; } catch { /* Older responses can report a path list. */ }
        const roots = resolveVanessaLibraryCatalogs(value, base);
        const add = item.settable && session.snapshot.capabilities?.settingsWrite?.supported && Array.isArray(value)
            ? async (folders: readonly string[]) => {
                const result = await session.withSettingsControl(settings => settings.set(item.key, JSON.stringify([...value, ...folders]), snapshot!.revision, item.current), current);
                if (!result.ok) { throw new Error(vscode.l10n.t('Vanessa did not confirm the library folder update.')); }
                return current();
            } : undefined;
        return { roots, add };
    }) && current();
}

