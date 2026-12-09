import { projectFormat } from './projectFormat';
import { legacyScenarioGroupId, readLegacyMetadata } from './projectLegacyMetadata';
import { isProjectSetupPending, projectTransitionPreservesSource } from './projectSetupGate';
import path from 'node:path';
import { ProjectLibraryStore, duplicateProjectEntitySources, projectEntityKey, type ProjectEntityIdentity, type ProjectEntityMetadata, type ProjectEntityMetadataPatch, type ProjectGroup, type ProjectLibrarySnapshot, type ProjectLibraryImport, type ProjectFileProgress, type ProjectLibraryReadMode } from './projectLibraryStore';
import type { TestInfo } from './types';
import { projectGroupDisplayKey, type ProjectDisplayGroup } from './projectGroupDisplayOrder';

const snapshots = new Map<string, ProjectLibrarySnapshot>();
const snapshotModes = new Map<string, string>();
const formatKey = (root: string) => { const format=projectFormat(root);return `${format.kind}:${format.token??''}`; };
const legacyPreviews = new Map<string, { input: ProjectLibraryImport; base?: ProjectLibrarySnapshot; value?: ProjectLibrarySnapshot }>();

/** Display legacy organization while setup postpones writes; persisted records always win. */
function snapshotForDisplay(root: string, snapshot: ProjectLibrarySnapshot): ProjectLibrarySnapshot {
    if (snapshot.conflictingKeys?.length || !isProjectSetupPending(root) || snapshot.legacyImports.includes('scenario')) { legacyPreviews.delete(root); return snapshot; }
    const preview = legacyPreviews.get(root);
    if (!preview) { return snapshot; }
    if (preview.base === snapshot && preview.value) { return preview.value; }
    const groups = [...snapshot.groups];
    const groupIds = new Map<string, string>();
    for (const imported of preview.input.groups) {
        const existing = groups.find(group => group.id === imported.id)
            ?? groups.find(group => group.name === imported.name && group.sections.some(section => section !== 'standalone'));
        if (existing) {
            groupIds.set(imported.id, existing.id);
            groups[groups.indexOf(existing)] = { ...existing, sections: (['main', 'process', 'standalone'] as const)
                .filter(section => existing.sections.includes(section) || imported.sections.includes(section)) };
        } else { groups.push(imported); groupIds.set(imported.id, imported.id); }
    }
    const metadata = { ...snapshot.metadata }; const identities = { ...snapshot.identities };
    const known = new Set(snapshot.knownScenarioKeys);
    for (const entity of preview.input.entities) {
        const key = projectEntityKey(entity.identity);
        if (metadata[key] || known.has(key)) { continue; }
        const groupId = entity.metadata.groupId ? groupIds.get(entity.metadata.groupId) ?? entity.metadata.groupId : entity.metadata.groupId;
        metadata[key] = { ...entity.metadata, ...(groupId !== undefined ? { groupId } : {}) };
        identities[key] = entity.identity;
    }
    preview.base = snapshot;
    preview.value = { ...snapshot, groups, metadata, identities };
    return preview.value;
}

export function cacheProjectLibrarySnapshot(root: string, snapshot: ProjectLibrarySnapshot): void {
    snapshots.set(path.resolve(root), snapshot); snapshotModes.set(path.resolve(root), formatKey(root));
}

/** Reuse metadata already discovered by project views; never start discovery for a dropdown. */
export function getCachedProjectLibrarySnapshot(root: string): ProjectLibrarySnapshot | undefined {
    const owner = path.resolve(root); const snapshot = snapshots.get(owner);
    if (snapshot && snapshotModes.get(owner) !== formatKey(owner)) { clearProjectLibrarySnapshot(owner); return undefined; }
    return snapshot ? snapshotForDisplay(owner, snapshot) : undefined;
}

/** Metadata watchers reuse the source catalog; source watchers remain responsible for discovery. */
export async function reloadProjectScenarioMetadata(infos: readonly TestInfo[], workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void): Promise<TestInfo[]> {
    const roots = new Map<string, ProjectEntityIdentity[]>();
    for (const info of infos) {
        const { root, identity } = location(info, workspaceRoots, scanRoots);
        const identities = roots.get(root) ?? [];
        identities.push(identity); roots.set(root, identities);
    }
    for (const [root, identities] of roots) {
        cacheProjectLibrarySnapshot(root, await createProjectLibraryStore(root, workspaceRoots, scanRoots, beforeWrite, identities).readMetadata('display'));
    }
    const validated = new Map<string, ProjectLibrarySnapshot | undefined>();
    return infos.map(info => {
        try {
            const { root, identity } = location(info, workspaceRoots, scanRoots);
            if (!validated.has(root)) { validated.set(root, getCachedProjectLibrarySnapshot(root)); }
            const snapshot = validated.get(root);
            return snapshot ? project(info, snapshot, identity) : info;
        } catch { return info; }
    });
}

export interface CreatedProjectScenarioMetadata {
    readonly main?: boolean;
    readonly groupName?: string;
    readonly order?: number;
    readonly category?: string;
}

function contains(root: string, file: string): boolean {
    const relative = path.relative(root, file);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

const reportedWarnings = new Set<string>();
let sourceCleanupGuard: (filePath: string) => boolean = () => false;
export function setProjectSourceCleanupGuard(guard: (filePath: string) => boolean): void { sourceCleanupGuard = guard; }

export function createProjectLibraryStore(root: string, workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void,
    sourceIdentities?: readonly ProjectEntityIdentity[], sourceTexts?: ReadonlyMap<string, string>, onProgress?: (progress: ProjectFileProgress) => void): ProjectLibraryStore {
    const owner = path.resolve(root);
    const discoveryRoots = [...new Set(scanRoots.map(value => path.resolve(value)))].filter(value =>
        contains(owner, value) && resolveProjectLibraryRoot(value, workspaceRoots, scanRoots) === owner);
    return new ProjectLibraryStore(owner, {
        discoveryRoots,
        excludedRoots: workspaceRoots.map(value => path.resolve(value)).filter(value => value !== owner && contains(owner, value)),
        sourceIdentities,
        sourceTexts,
        onProgress,
        canCleanSource: filePath => !projectTransitionPreservesSource(filePath) && sourceCleanupGuard(filePath),
        beforeWrite: () => beforeWrite?.(owner),
        onWarning: message => {
            const key = `${owner}:${message}`;
            if (!reportedWarnings.has(key)) { reportedWarnings.add(key); console.warn(`[ProjectLibrary] ${message}`); }
        }
    });
}

export function resolveProjectLibraryRoot(filePath: string, workspaceRoots: readonly string[], scanRoots: readonly string[]): string {
    for (const roots of [workspaceRoots, scanRoots]) {
        const root = roots.map(value => path.resolve(value)).filter(value => contains(value, path.resolve(filePath)))
            .sort((left, right) => right.length - left.length)[0];
        if (root) { return root; }
    }
    throw new Error('The source is outside the configured project and test roots.');
}

export function resolveProjectEntityIdentity(filePath: string, root: string, kind: ProjectEntityIdentity['kind'], uid?: string): ProjectEntityIdentity {
    if (!contains(path.resolve(root), path.resolve(filePath))) { throw new Error('Project metadata requires a source inside its project root.'); }
    return { kind, relativePath: path.relative(root, filePath).split(path.sep).join('/'), ...(uid?.trim() ? { uid: uid.trim() } : {}) };
}

function location(info: TestInfo, workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void) {
    const root = resolveProjectLibraryRoot(info.yamlFileUri.fsPath, workspaceRoots, scanRoots);
    const identity = resolveProjectEntityIdentity(info.yamlFileUri.fsPath, root, info.kind === 'process' ? 'process' : 'scenario', info.uid);
    return { root, identity, store: createProjectLibraryStore(root, workspaceRoots, scanRoots, beforeWrite, [identity]) };
}

function project(info: TestInfo, snapshot: ProjectLibrarySnapshot, identity: ProjectEntityIdentity): TestInfo {
    const metadata = snapshot.metadata[projectEntityKey(identity)];
    const main = info.kind === 'process' || info.hasTestSettings || !!info.tabName || (metadata && Object.hasOwn(metadata, 'groupId'));
    if (!main && !metadata && !snapshot.legacyImports.includes('scenario')) { return info; }
    const group = metadata?.groupId ? snapshot.groups.find(value => value.id === metadata.groupId) : undefined;
    return { ...info, ...(main ? { tabName: group?.name ?? 'Ungrouped', order: metadata?.order ?? Infinity } : {}),
        scenarioDescription: metadata?.description ?? '', scenarioCategory: metadata?.category ?? '' };
}

export function applyCachedProjectScenarioMetadata(info: TestInfo, workspaceRoots: readonly string[], scanRoots: readonly string[]): TestInfo {
    try {
        const { root, identity } = location(info, workspaceRoots, scanRoots);
        const snapshot = getCachedProjectLibrarySnapshot(root);
        return snapshot ? project(info, snapshot, identity) : info;
    } catch { return info; }
}

export function hasCachedProjectScenarioMetadata(info: TestInfo, workspaceRoots: readonly string[], scanRoots: readonly string[]): boolean {
    try {
        const { root, identity } = location(info, workspaceRoots, scanRoots);
        const snapshot = snapshots.get(root);
        return !!snapshot && (snapshot.legacyImports.includes('scenario') || !!snapshot.metadata[projectEntityKey(identity)]);
    }
    catch { return false; }
}

export async function loadProjectScenarioMetadata(infos: readonly TestInfo[], workspaceRoots: readonly string[], scanRoots: readonly string[], importLegacy = true,
    beforeWrite?: (root: string) => void, sourceTexts?: ReadonlyMap<string, string>, onProgress?: (progress: ProjectFileProgress) => void,
    mode: ProjectLibraryReadMode = 'strict'): Promise<TestInfo[]> {
    const byRoot = new Map<string, { items: TestInfo[]; identities: ProjectEntityIdentity[] }>();
    for (const info of infos) {
        const { root, identity } = location(info, workspaceRoots, scanRoots);
        const batch = byRoot.get(root) ?? { items: [], identities: [] };
        batch.items.push(info); batch.identities.push(identity); byRoot.set(root, batch);
    }
    if (mode === 'strict') {
        for (const [root, { identities }] of byRoot) {
            const [duplicate] = duplicateProjectEntitySources(identities);
            if (duplicate) {
                const [left, right] = duplicate.paths.map(file => path.join(root, file));
                throw new Error(`Duplicate scenario/process UID: ${left}; ${right}. Assign unique UIDs before importing project metadata.`);
            }
        }
    }
    for (const [root, { items, identities }] of byRoot) {
        const store = createProjectLibraryStore(root, workspaceRoots, scanRoots, beforeWrite, identities, sourceTexts, onProgress);
        let snapshot = !importLegacy ? await store.readMetadata(mode) : sourceTexts ? await store.readKnownSources(mode) : await store.read(mode);
        if (snapshot.conflictingKeys?.length) {
            cacheProjectLibrarySnapshot(root, snapshot);
            continue;
        }
        if (importLegacy && !snapshot.legacyImports.includes('scenario')) {
            const groups = new Map<string, ProjectGroup>();
            const entities: Array<{ identity: ProjectEntityIdentity; metadata: ProjectEntityMetadata }> = [];
            for (const info of items) {
                const section = info.kind === 'process' ? 'process' : 'main';
                let group: ProjectGroup | undefined;
                if (info.tabName?.trim()) {
                    const name = info.tabName.trim();
                    group = groups.get(name) ?? snapshot.groups.find(value => value.name === name && value.sections.some(value => value !== 'standalone'));
                    if (!group) {
                        group = { id: legacyScenarioGroupId(name), name, sections: [section], order: groups.size };
                    } else if (!group.sections.includes(section)) { group = { ...group, sections: [...group.sections, section] }; }
                    groups.set(name, group);
                }
                entities.push({ identity: resolveProjectEntityIdentity(info.yamlFileUri.fsPath, root, info.kind === 'process' ? 'process' : 'scenario', info.uid),
                    metadata: { ...(group ? { groupId: group.id } : info.kind === 'process' || info.hasTestSettings ? { groupId: '' } : {}), ...(Number.isFinite(info.order) ? { order: info.order } : {}),
                        ...(info.scenarioDescription !== undefined ? { description: info.scenarioDescription } : {}),
                        ...(info.scenarioCategory !== undefined ? { category: info.scenarioCategory } : {}) } });
            }
            const input = { groups: [...groups.values()], entities };
            if (projectFormat(root).kind !== 'v3' || isProjectSetupPending(root)) { legacyPreviews.set(root, { input }); }
            else { beforeWrite?.(root); snapshot = await store.importLegacy(input, 'scenario'); }
        } else if (importLegacy && !isProjectSetupPending(root) && snapshot.knownScenarioKeys !== undefined) {
            const seeds: Parameters<ProjectLibraryStore['seedLegacyEntities']>[0][number][] = [];
            const known = new Set(snapshot.knownScenarioKeys);
            for (const info of items) {
                const identity = resolveProjectEntityIdentity(info.yamlFileUri.fsPath, root, info.kind === 'process' ? 'process' : 'scenario', info.uid);
                const key = projectEntityKey(identity);
                if (snapshot.metadata[key] || known.has(key)) { continue; }
                seeds.push({ identity, metadata: {
                    ...(info.kind === 'process' || info.hasTestSettings ? { groupId: '' } : {}),
                    ...(Number.isFinite(info.order) ? { order: info.order } : {}),
                    description: info.scenarioDescription ?? '', category: info.scenarioCategory ?? ''
                }, groupSeed: info.tabName ? { name: info.tabName, section: info.kind === 'process' ? 'process' : 'main' } : undefined });
            }
            if (seeds.length) { beforeWrite?.(root); snapshot = await store.seedLegacyEntities(seeds); }
        }
        cacheProjectLibrarySnapshot(root, snapshot);
    }
    // Validate the branch once per root for this synchronous projection batch.
    const validated = new Map([...byRoot.keys()].map(root => [root, getCachedProjectLibrarySnapshot(root)]));
    return infos.map(info => { const { root, identity } = location(info, workspaceRoots, scanRoots); return project(info, validated.get(root)!, identity); });
}

export async function renameProjectLibraryGroup(groupId: string, expectedName: string, name: string, roots: readonly string[], beforeWrite: (root: string) => void, scanRoots: readonly string[] = roots): Promise<void> {
    const targets: ProjectLibraryStore[] = [];
    for (const root of roots) {
        const store = createProjectLibraryStore(root, roots, scanRoots, beforeWrite);
        const snapshot = await store.read();
        const group = snapshot.groups.find(value => value.id === groupId);
        if (!group || group.name !== expectedName) { throw new Error('The group changed. Refresh the panel and try again.'); }
        beforeWrite(root);
        if (snapshot.groups.some(value => value.id !== groupId && value.name === name && value.sections.some(section => group.sections.includes(section)))) {
            throw new Error('A group with this name already exists.');
        }
        targets.push(store);
    }
    for (const store of targets) { await store.renameGroup(groupId, name); }
}

export async function writeProjectScenarioMetadata(info: TestInfo, patch: ProjectEntityMetadataPatch, workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void): Promise<void> {
    const { root, identity, store } = location(info, workspaceRoots, scanRoots, beforeWrite);
    await store.setMetadata(identity, patch);
    cacheProjectLibrarySnapshot(root, await store.read());
}

export async function registerProjectScenarioMetadata(info: TestInfo, workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void, createdMetadata?: CreatedProjectScenarioMetadata): Promise<void> {
    const { store } = location(info, workspaceRoots, scanRoots, beforeWrite);
    const groupName = (createdMetadata?.groupName ?? info.tabName)?.trim();
    const group = groupName ? await store.ensureGroup(groupName, info.kind === 'process' ? 'process' : 'main') : undefined;
    const main = createdMetadata?.main || info.kind === 'process' || !!info.tabName;
    const order = createdMetadata?.order ?? info.order;
    await writeProjectScenarioMetadata(info, { ...(group ? { groupId: group.id } : main ? { groupId: '' } : {}),
        ...(Number.isFinite(order) ? { order } : {}), description: info.scenarioDescription ?? '',
        category: createdMetadata?.category ?? info.scenarioCategory ?? '' }, workspaceRoots, scanRoots, beforeWrite);
}

export async function remapProjectScenarioMetadata(previous: TestInfo, next: TestInfo, workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void): Promise<void> {
    const old = location(previous, workspaceRoots, scanRoots, beforeWrite);
    const target = location(next, workspaceRoots, scanRoots, beforeWrite);
    if (old.root === target.root) {
        const store = createProjectLibraryStore(old.root, workspaceRoots, scanRoots, beforeWrite, [old.identity, target.identity]);
        await store.remapEntity(old.identity, target.identity);
        snapshots.set(old.root, await store.read());
        return;
    }
    const oldSnapshot = await old.store.read();
    const targetSnapshot = await target.store.read();
    const oldMetadata = oldSnapshot.metadata[projectEntityKey(old.identity)];
    const targetMetadata = targetSnapshot.metadata[projectEntityKey(target.identity)];
    if (oldMetadata && targetMetadata) {
        throw new Error(`Project metadata conflict: the destination already has metadata for ${target.identity.relativePath}. Resolve both records before moving them.`);
    }
    const metadata = oldMetadata ?? targetMetadata;
    if (!metadata) { return; }
    beforeWrite?.(old.root); beforeWrite?.(target.root);
    const oldGroup = oldSnapshot.groups.find(group => group.id === metadata.groupId);
    const group = oldGroup ? await target.store.ensureGroup(oldGroup.name, next.kind === 'process' ? 'process' : 'main', oldGroup.id) : undefined;
    await target.store.setMetadata(target.identity, { ...metadata, groupId: group?.id ?? '' });
    if (oldMetadata) { await old.store.deleteMetadata(old.identity); }
    snapshots.set(old.root, await old.store.read()); snapshots.set(target.root, await target.store.read());
}

export async function loadProjectLibraryGroups(workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void): Promise<ProjectGroup[]> {
    const owned = await loadProjectLibraryOwnedGroups(workspaceRoots, scanRoots, beforeWrite);
    const groups = new Map<string, ProjectGroup>();
    for (const group of owned) {
        const key = JSON.stringify([group.id, group.name]);
        const previous = groups.get(key);
        const shared: ProjectGroup = { id: group.id, name: group.name, sections: group.sections, order: group.order };
        groups.set(key, previous ? { ...shared, sections: [...new Set([...previous.sections, ...group.sections])],
            order: Math.min(previous.order, group.order) } : shared);
    }
    return [...groups.values()].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

export async function loadProjectLibraryOwnedGroups(workspaceRoots: readonly string[], scanRoots: readonly string[], beforeWrite?: (root: string) => void): Promise<ProjectDisplayGroup[]> {
    const roots = new Set(workspaceRoots.map(root => path.resolve(root)));
    for (const root of scanRoots) { roots.add(resolveProjectLibraryRoot(root, workspaceRoots, scanRoots)); }
    const groups: ProjectDisplayGroup[] = [];
    for (const root of roots) {
        const snapshot = snapshotForDisplay(root, await createProjectLibraryStore(root, workspaceRoots, scanRoots, beforeWrite).readMetadata());
        for (const group of snapshot.groups) {
            groups.push({ ...group, projectRoot: root, key: projectGroupDisplayKey(root, group.id) });
        }
    }
    return groups.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
}

/** Update one inline source without replacing the cached organization of other legacy sources. */
export function cacheLegacyScenario(info: TestInfo, workspaceRoots: readonly string[], scanRoots: readonly string[], source: string): void {
    const { root, identity } = location(info, workspaceRoots, scanRoots);
    const old = legacyPreviews.get(root)?.input ?? { groups: [], entities: [] };
    const legacy = readLegacyMetadata(source); const section = info.kind === 'process' ? 'process' : 'main';
    const group = legacy.group ? { ...legacy.group, sections: [section] as ProjectGroup['sections'], order: 0 } : undefined;
    const groups = group && !old.groups.some(value => value.id === group.id) ? [...old.groups, group] : old.groups;
    legacyPreviews.set(root, { input: { groups, entities: [...old.entities.filter(value => projectEntityKey(value.identity) !== projectEntityKey(identity)), { identity, metadata: legacy.values }] } });
    cacheProjectLibrarySnapshot(root, { groups: [], metadata: {}, identities: {}, legacyImports: [], knownScenarioKeys: [] });
}

export function clearProjectLibrarySnapshot(root?: string): void {
    if(root){const owner=path.resolve(root);snapshots.delete(owner);snapshotModes.delete(owner);legacyPreviews.delete(owner);}
    else{snapshots.clear();snapshotModes.clear();legacyPreviews.clear();}
}
