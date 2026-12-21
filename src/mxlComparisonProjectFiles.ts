import fs from 'node:fs/promises';
import path from 'node:path';
import { collectTreeWithConcurrencyLimit } from './boundedConcurrency';

export type MxlProjectGroup = 'source' | 'compiled' | 'standalone';

export interface MxlProjectRoot {
    readonly directory: string;
    readonly project: string;
    readonly group: MxlProjectGroup;
}

export interface MxlProjectFile {
    readonly path: string;
    readonly label: string;
    readonly groups: readonly MxlProjectGroup[];
}

const key = (directory: string): string => process.platform === 'win32' ? path.resolve(directory).toLowerCase() : path.resolve(directory);

function inside(parent: string, candidate: string): boolean {
    const relative = path.relative(parent, candidate);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

/** Walk only the configured test directories, with more specific roots owning their own subtree. */
export async function collectMxlProjectFiles(roots: readonly MxlProjectRoot[], runtimeDirectories: readonly string[],
    cancelled: () => boolean = () => false): Promise<MxlProjectFile[]> {
    const rootMap = new Map<string, { directory: string; project: string; groups: Set<MxlProjectGroup> }>();
    const excluded = new Set(runtimeDirectories.flatMap(directory => [key(directory), key(path.join(directory, 'agent'))]));
    for (const root of roots) {
        const rootKey = key(root.directory);
        if (runtimeDirectories.some(directory => inside(key(path.join(directory, 'agent')), rootKey))) { continue; }
        const existing = rootMap.get(rootKey);
        if (existing) { existing.groups.add(root.group); }
        else { rootMap.set(rootKey, { directory: path.resolve(root.directory), project: root.project, groups: new Set([root.group]) }); }
    }
    const projects = new Set(roots.map(root => key(root.project)));
    const results: MxlProjectFile[] = [];
    for (const root of rootMap.values()) {
        if (cancelled()) { break; }
        const files = await collectTreeWithConcurrencyLimit<string, string>(root.directory, 12, async directory => {
            const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
            const children: string[] = [];
            const values: string[] = [];
            for (const entry of entries) {
                const entryPath = path.join(directory, entry.name);
                if (entry.isDirectory()) {
                    if (!['.git', '.kot', 'node_modules'].includes(entry.name) && !rootMap.has(key(entryPath)) && !excluded.has(key(entryPath))) {
                        children.push(entryPath);
                    }
                } else if (entry.isFile() && /\.mxl$/iu.test(entry.name)) { values.push(entryPath); }
            }
            return { children, values };
        }, cancelled);
        for (const filePath of files) {
            const label = inside(root.project, filePath)
                ? (projects.size > 1 ? path.join(path.basename(root.project), path.relative(root.project, filePath)) : path.relative(root.project, filePath))
                : filePath;
            results.push({ path: filePath, label, groups: [...root.groups] });
        }
    }
    return results.sort((left, right) => left.label.localeCompare(right.label, undefined, { numeric: true }));
}
