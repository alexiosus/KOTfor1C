import * as path from 'node:path';
import type { VanessaRuntimeSettings, VanessaSettingsReply } from './vanessaControlSettings';

export const libraryKey = 'КаталогиБиблиотек';

// Vanessa .47 returns a 1C value list, e.g. [C:\A, C:\A, C:\B]. Its allowed_values
// are deduplicated, so using those for a write would lose existing entries.
export function parseLibraryPaths(value: string): string[] | undefined {
    if (typeof value !== 'string') { return undefined; }
    const raw = value.trim();
    if (!raw.startsWith('[') || !raw.endsWith(']')) { return undefined; }
    const absolute = (entry: unknown): entry is string => typeof entry === 'string' &&
        /^(?:[A-Za-z]:[\\/]|\\\\[^\\]|\/)/u.test(entry) && !/[\r\n"]/u.test(entry);
    try {
        const list: unknown = JSON.parse(raw);
        return Array.isArray(list) && list.every(absolute) ? list : undefined;
    } catch {
        const entries = raw.slice(1, -1).split(/,\s*(?=[A-Za-z]:[\\/]|\\\\|\/)/u).map(item => item.trim());
        return entries.every(absolute) ? entries : undefined;
    }
}

export function librarySnapshot(reply: VanessaSettingsReply, preserveCi: boolean) {
    const item = reply.item ?? reply.items?.find(entry => entry.key === libraryKey);
    if (!reply.ok || item?.key !== libraryKey || item.current_present === false) { return undefined; }
    const roots = parseLibraryPaths(item.current);
    if (!roots) { return undefined; }
    const method = item.requires_restart ? undefined : item.apply_supported && preserveCi ? 'apply' as const
        : item.settable ? 'set' as const : undefined;
    return { roots, method, revision: reply.revision, current: item.current };
}

export type LibrarySnapshot = NonNullable<ReturnType<typeof librarySnapshot>>;

function clean(reply: VanessaSettingsReply): boolean {
    return reply.ok && !reply.ignored.length && !reply.errors.length && !reply.out_of_scope.length &&
        !reply.reset_keys?.length && reply.changed.every(key => key === libraryKey) &&
        reply.applied.every(key => key === libraryKey) && (!reply.would_apply || reply.would_apply.every(key => key === libraryKey));
}

export async function appendLibraryPaths(settings: VanessaRuntimeSettings, baseline: LibrarySnapshot,
    additions: readonly string[], basePath: string): Promise<LibrarySnapshot | undefined> {
    const { method, revision, current } = baseline;
    if (!method || !additions.length || !additions.every(folder => path.isAbsolute(folder))) { return undefined; }
    const read = async () => librarySnapshot(await settings.get(libraryKey), method === 'apply');
    const before = await read();
    if (before?.revision !== revision || before.current !== current || before.method !== method) { return undefined; }
    const roots = [...baseline.roots, ...additions];
    if (method === 'apply') {
        const parameters = JSON.stringify({ [libraryKey]: roots });
        const plan = await settings.apply(parameters, basePath, revision, true, true);
        if (!clean(plan) || !plan.dry_run || !plan.changed.includes(libraryKey)) { return undefined; }
        const result = await settings.apply(parameters, basePath, revision, false, true);
        if (!clean(result) || result.dry_run || !result.applied.includes(libraryKey)) { return undefined; }
    } else if (!clean(await settings.set(libraryKey, JSON.stringify(roots), revision, current))) { return undefined; }
    const after = await read();
    return after && roots.length === after.roots.length &&
        roots.every((folder, i) => path.relative(folder, after.roots[i]) === '') ? after : undefined;
}
