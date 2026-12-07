import type * as vscode from 'vscode';
import { findObjectKeyByAlias, parseAdditionalParameterPointer } from './vanessaLaunchJson';

export type KotProfileValues = Readonly<Record<string, unknown>>;

type Workspace = Pick<typeof vscode.workspace, 'getConfiguration' | 'onDidChangeConfiguration' | 'workspaceFolders' | 'getWorkspaceFolder' | 'isTrusted'>;
type Profile = { readonly id: string; readonly values: KotProfileValues };
type ProfileWriter = (id: string, key: string, value: unknown) => Promise<void>;
type ProfileListener = (event: vscode.ConfigurationChangeEvent) => unknown;

export const vanessaEpfSetting = 'runVanessa.vanessaEpfPath';
export const vanessaLibrariesSetting = 'runVanessa.libraryDirectories';
export function isVanessaLibraryCatalogParameter(key: string): boolean {
    const leaf = (parseAdditionalParameterPointer(key) ?? [key]).at(-1);
    return typeof leaf === 'string' && !!findObjectKeyByAlias({ КаталогиБиблиотек: [] }, leaf);
}
const prefix = 'kotTestToolkit.';
const profiled = new Set([vanessaEpfSetting, vanessaLibrariesSetting]);
const listeners = new Set<ProfileListener>();
let profile: Profile | undefined;
let writeProfile: ProfileWriter | undefined;

export function readKotProfileSettings(): Profile | undefined { return profile; }

export function configureKotProfileSettings(keys: readonly string[], writer: ProfileWriter): void {
    profile = undefined;
    profiled.clear();
    for (const key of keys) { profiled.add(key.replace(/^kotTestToolkit\./u, '')); }
    writeProfile = writer;
}

export function normalizeKotProfileValues(value: unknown): Record<string, unknown> {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).filter(([key, entry]) => profiled.has(key) && entry !== undefined)) : {};
}

export function publishKotProfileSettings(id: string, values: KotProfileValues): void {
    if (!writeProfile) { return; }
    const previous = profile;
    profile = { id, values };
    const changed = [...new Set([...Object.keys(previous?.values ?? {}), ...Object.keys(values)])]
        .filter(key => JSON.stringify(previous?.values[key]) !== JSON.stringify(values[key])).map(key => prefix + key);
    if (!changed.length) { return; }
    for (const listener of [...listeners]) {
        try {
            const result = listener({ affectsConfiguration: section => changed.some(key => key === section || key.startsWith(section + '.') || section.startsWith(key + '.')) });
            void Promise.resolve(result).catch(error => console.error('[KOT settings]', error));
        } catch (error) { console.error('[KOT settings]', error); }
    }
}

/** Keep VS Code defaults and scopes underneath the active KOT profile. */
export function kotWorkspace(native: Workspace): Pick<Workspace, 'getConfiguration' | 'onDidChangeConfiguration'> {
    return {
        getConfiguration(section, scope) {
            const config = native.getConfiguration(section, scope);
            if (!profile || native.isTrusted === false || section !== 'kotTestToolkit' && !section?.startsWith(prefix)) { return config; }
            const selected = profile;
            const qualifier = section === 'kotTestToolkit' ? '' : section.slice(prefix.length) + '.';
            const keyOf = (key: string) => qualifier + key;
            const has = (key: string) => Object.hasOwn(selected.values, keyOf(key));
            return {
                get: (key: string, fallback?: unknown) => has(key) ? structuredClone(selected.values[keyOf(key)]) : config.get(key, fallback),
                has: (key: string) => has(key) || config.has(key),
                inspect: (key: string) => {
                    const inspected = config.inspect(key);
                    return has(key) ? { ...inspected, key: prefix + keyOf(key), workspaceFolderValue: structuredClone(selected.values[keyOf(key)]) } : inspected;
                },
                update: (key: string, value: unknown, target?: vscode.ConfigurationTarget | boolean | null, overrideInLanguage?: boolean) => {
                    const profileKey = keyOf(key);
                    // ConfigurationTarget.Global is 1. Boolean true is its legacy equivalent.
                    if (writeProfile && native.workspaceFolders?.length && profiled.has(profileKey) && target !== 1 && target !== true && !overrideInLanguage) {
                        return writeProfile(selected.id, profileKey, value);
                    }
                    return config.update(key, value, target, overrideInLanguage);
                }
            } as vscode.WorkspaceConfiguration;
        },
        onDidChangeConfiguration(listener, thisArgs, disposables) {
            const call = (event: vscode.ConfigurationChangeEvent) => listener.call(thisArgs, event);
            const subscription = native?.onDidChangeConfiguration?.(call);
            listeners.add(call);
            const result = { dispose() { listeners.delete(call); subscription?.dispose(); } };
            disposables?.push(result);
            return result;
        }
    };
}
