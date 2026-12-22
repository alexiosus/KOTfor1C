import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { localFileUri, virtualFilePath } from './helpers/filePaths';
import type { ProjectDefinitionFileRecord } from '../src/projectDefinition';
import type { UserStepLibraryInspectionCache } from '../src/userStepLibraryState';
import {
    parseProjectDefinitionCache,
    ProjectDefinitionCache
} from '../src/projectDefinitionCache';
import {
    ProjectDefinitionIndexService,
    type ProjectDefinitionCacheStore,
    type ProjectDefinitionFileSystem,
    type ProjectDefinitionIndexConfiguration,
    type ProjectDefinitionWatcherCallbacks
} from '../src/projectDefinitionIndexService';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
}

interface MemoryFile {
    content: string;
    mtimeMs: number;
}

class MemoryFileSystem implements ProjectDefinitionFileSystem {
    readonly files = new Map<string, MemoryFile>();
    readonly realpathAliases = new Map<string, string>();
    readonly directoryReads: string[] = [];
    readonly fileReads: string[] = [];
    activeDirectoryReads = 0;
    maxDirectoryReads = 0;
    activeFileReads = 0;
    maxFileReads = 0;
    activeRealpaths = 0;
    maxRealpaths = 0;
    readonly realpaths: string[] = [];
    delay = false;
    blockedDirectory?: { path: string; gate: ReturnType<typeof deferred<void>> };
    blockedRealpath?: { path: string; gate: ReturnType<typeof deferred<void>> };

    setFile(filePath: string, content: string, mtimeMs = Date.now()): void {
        this.files.set(virtualFilePath(filePath), { content, mtimeMs });
    }

    setRealpathAlias(aliasPath: string, physicalPath: string): void {
        this.realpathAliases.set(virtualFilePath(aliasPath), virtualFilePath(physicalPath));
    }

    private physicalPath(filePath: string): string {
        const normalized = virtualFilePath(filePath);
        return this.realpathAliases.get(normalized) ?? normalized;
    }

    deleteFile(filePath: string): void {
        this.files.delete(virtualFilePath(filePath));
    }

    async readDirectory(directoryPath: string) {
        const normalized = virtualFilePath(directoryPath);
        this.directoryReads.push(normalized);
        this.activeDirectoryReads += 1;
        this.maxDirectoryReads = Math.max(this.maxDirectoryReads, this.activeDirectoryReads);
        if (this.blockedDirectory?.path === normalized) {
            await this.blockedDirectory.gate.promise;
        } else if (this.delay) {
            await new Promise(resolve => setImmediate(resolve));
        }
        const prefix = normalized.endsWith('/') ? normalized : `${normalized}/`;
        const entries = new Map<string, 'file' | 'directory'>();
        for (const filePath of this.files.keys()) {
            if (!filePath.startsWith(prefix)) {
                continue;
            }
            const tail = filePath.slice(prefix.length);
            const slash = tail.indexOf('/');
            entries.set(slash < 0 ? tail : tail.slice(0, slash), slash < 0 ? 'file' : 'directory');
        }
        this.activeDirectoryReads -= 1;
        return [...entries].map(([name, type]) => ({ name, type }));
    }

    async stat(filePath: string) {
        const file = this.files.get(this.physicalPath(filePath));
        if (!file) {
            throw new Error(`ENOENT: ${filePath}`);
        }
        return { size: Buffer.byteLength(file.content), mtimeMs: file.mtimeMs };
    }

    async readFile(filePath: string) {
        const normalized = this.physicalPath(filePath);
        const file = this.files.get(normalized);
        if (!file) {
            throw new Error(`ENOENT: ${filePath}`);
        }
        this.fileReads.push(normalized);
        this.activeFileReads += 1;
        this.maxFileReads = Math.max(this.maxFileReads, this.activeFileReads);
        if (this.delay) {
            await new Promise(resolve => setImmediate(resolve));
        }
        this.activeFileReads -= 1;
        return file.content;
    }

    async realpath(value: string): Promise<string> {
        this.realpaths.push(virtualFilePath(value));
        this.activeRealpaths += 1;
        this.maxRealpaths = Math.max(this.maxRealpaths, this.activeRealpaths);
        try {
            if (this.blockedRealpath?.path === virtualFilePath(value)) {
                await this.blockedRealpath.gate.promise;
            } else if (this.delay) {
                await new Promise(resolve => setImmediate(resolve));
            }
            return this.physicalPath(value);
        } finally {
            this.activeRealpaths -= 1;
        }
    }
}

class MemoryCache implements ProjectDefinitionCacheStore {
    records: readonly ProjectDefinitionFileRecord[] | null = null;
    loads = 0;
    saves = 0;

    async load(): Promise<readonly ProjectDefinitionFileRecord[] | null> {
        this.loads += 1;
        return this.records;
    }

    async save(_configurationIdentity: string, _parserVersion: string, records: readonly ProjectDefinitionFileRecord[]) {
        this.saves += 1;
        this.records = records;
    }
}

class WatchHarness {
    readonly callbacks = new Map<string, ProjectDefinitionWatcherCallbacks>();
    readonly disposed: string[] = [];

    watch = (root: string, callbacks: ProjectDefinitionWatcherCallbacks) => {
        this.callbacks.set(root, callbacks);
        return {
            dispose: () => {
                this.disposed.push(root);
                this.callbacks.delete(root);
            }
        };
    };
}

const exportFeature = (title: string) => [
    '@ExportScenarios',
    'Feature: Project exports',
    '',
    `Scenario: ${title}`,
    '    Given ready'
].join('\n');

const userStep = (title: string) => [
    'Функция ПолучитьСписокТестов(Контекст) Экспорт',
    '    ВсеТесты = Новый Массив;',
    `    Ванесса.ДобавитьШагВМассивТестов(ВсеТесты, "Step()", "Step", "${title}", "", "");`,
    '    Возврат ВсеТесты;',
    'КонецФункции'
].join('\n');

test('library changes update step availability and view identity even without a BSL text change', async () => {
    const fileSystem = new MemoryFileSystem();
    const watchers = new WatchHarness();
    const source = '/workspace/active/step_definitions-src/Steps/Module.bsl';
    fileSystem.setFile(source, userStep('И готовый шаг'), 1);
    let status: 'ready' | 'stale' | 'uncompiled' = 'ready';
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'test', fileSystem, watch: watchers.watch,
        resolveUserStepLibrary: async () => ({ status, sourceDirectory: '/workspace/active/step_definitions-src/Steps' })
    });
    service.startProfile(configuration('active'));
    await service.waitForIdle();
    const original = service.getSnapshot()!;
    assert.equal(original.definitions[0].userStepLibrary?.status, 'ready');
    status = 'stale';
    watchers.callbacks.get('/workspace/active')!.change('/workspace/active/step_definitions/Steps.epf');
    await service.waitForIdle();
    assert.equal(service.getSnapshot()!.definitions[0].userStepLibrary?.status, 'stale');
    assert.notEqual(service.getSnapshot()!.identity, original.identity);
    status = 'uncompiled';
    watchers.callbacks.get('/workspace/active')!.delete('/workspace/active/step_definitions/Steps.epf');
    await service.waitForIdle();
    assert.equal(service.getSnapshot()!.definitions[0].userStepLibrary?.status, 'uncompiled');
    service.dispose();
});

test('library rebuild does not reuse stale parsed registrations when source size and mtime are unchanged', async () => {
    const fileSystem = new MemoryFileSystem();
    const watchers = new WatchHarness();
    const source = '/workspace/active/step_definitions-src/Steps/Module.bsl';
    fileSystem.setFile(source, userStep('И старый шаг'), 1);
    let records: readonly ProjectDefinitionFileRecord[] = [];
    let status: 'ready' | 'stale' = 'ready';
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'test', fileSystem, watch: watchers.watch,
        cache: { load: async () => records, save: async (_configuration, _parser, current) => { records = current; } },
        resolveUserStepLibrary: async () => ({ status, sourceDirectory: '/workspace/active/step_definitions-src/Steps' })
    });
    service.startProfile(configuration('active')); await service.waitForIdle();
    fileSystem.setFile(source, userStep('И свежий шаг'), 1);
    status = 'stale'; watchers.callbacks.get('/workspace/active')!.change(source); await service.waitForIdle();
    status = 'ready'; watchers.callbacks.get('/workspace/active')!.change('/workspace/active/step_definitions/Steps.epf'); await service.waitForIdle();
    assert.equal(service.getSnapshot()!.definitions[0].template, 'И свежий шаг');
    assert.equal(service.getSnapshot()!.definitions[0].userStepLibrary?.status, 'ready');
    service.dispose();
});

function configuration(
    profileId: string,
    root = `/workspace/${profileId}`,
    identity = `configuration-${profileId}`
): ProjectDefinitionIndexConfiguration {
    return {
        identity,
        workspaceFolderPath: '/workspace',
        workspaceFolderUri: localFileUri("/workspace"),
        profileId,
        libraryRootPaths: [root],
        warnings: []
    };
}

function createService(
    fileSystem: MemoryFileSystem,
    options: {
        cache?: MemoryCache;
        watches?: WatchHarness;
        concurrency?: number;
    } = {}
) {
    return new ProjectDefinitionIndexService({
        parserVersion: 'parser-v1',
        fileSystem,
        cache: options.cache ?? new MemoryCache(),
        watch: options.watches?.watch,
        directoryConcurrency: options.concurrency ?? 2,
        readConcurrency: options.concurrency ?? 2,
        yieldEvery: 2
    });
}

test('overlapping roots reuse directory reads and resolve only their roots', async t => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.delay = true;
    for (let index = 0; index < 12; index++) {
        fileSystem.setFile(`/workspace/active/nested/${index}.feature`, exportFeature(`Export ${index}`));
    }
    const service = createService(fileSystem, { concurrency: 3 });
    t.after(() => service.dispose());
    service.startProfile({ ...configuration('active'), libraryRootPaths: ['/workspace/active', '/workspace/active/nested'] });
    await service.waitForIdle();
    assert.equal(service.getSnapshot()!.definitions.length, 12);
    assert.equal(fileSystem.directoryReads.filter(directory => directory === '/workspace/active/nested').length, 1);
    assert.deepEqual(fileSystem.realpaths, ['/workspace/active', '/workspace/active/nested']);
    assert.equal(fileSystem.fileReads.length, 12);
});

test('canonical root traversal keeps navigable aliases and skips nested junctions', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-index-paths-'));
    t.after(async () => {
        assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep));
        await fs.rm(root, { recursive: true, force: true });
    });
    const physical = path.join(root, 'physical');
    const alias = path.join(root, 'alias');
    const other = path.join(root, 'other');
    await fs.mkdir(physical);
    await fs.mkdir(other);
    await fs.writeFile(path.join(physical, 'Export.feature'), exportFeature('Visible export'));
    await fs.writeFile(path.join(other, 'Hidden.feature'), exportFeature('Unconfigured export'));
    await fs.symlink(physical, alias, 'junction');
    await fs.symlink(other, path.join(physical, 'linked'), 'junction');
    const realpaths: string[] = [];
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'test',
        fileSystem: {
            readDirectory: async directory => (await fs.readdir(directory, { withFileTypes: true }))
                .filter(entry => entry.isDirectory() || entry.isFile())
                .map(entry => ({ name: entry.name, type: entry.isDirectory() ? 'directory' as const : 'file' as const })),
            stat: file => fs.stat(file),
            readFile: file => fs.readFile(file, 'utf8'),
            realpath: file => { realpaths.push(file); return fs.realpath(file); }
        }
    });
    t.after(() => service.dispose());
    service.startProfile(configuration('active', alias));
    await service.waitForIdle();
    assert.deepEqual(realpaths, [alias]);
    assert.deepEqual(service.getSnapshot()!.definitions.map(item => item.template), ['Visible export']);
    assert.equal(service.getSnapshot()!.definitions[0].definitionLocation!.uri, localFileUri(path.join(alias, 'Export.feature')));
});

test('only registered BSL modules inspect libraries and share a cache limited to one scan', async t => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.setFile('/workspace/active/First.bsl', userStep('First step'));
    fileSystem.setFile('/workspace/active/Second.bsl', userStep('Second step'));
    fileSystem.setFile('/workspace/active/Utilities.bsl', 'Процедура Helper()\nКонецПроцедуры');
    const inspections: Array<{ source: string; cache: UserStepLibraryInspectionCache | undefined }> = [];
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'test', fileSystem,
        resolveUserStepLibrary: async (source, _root, cache) => {
            inspections.push({ source, cache });
            return { status: 'ready', sourceDirectory: '/workspace/active' };
        }
    });
    t.after(() => service.dispose());
    service.startProfile(configuration('active'));
    await service.waitForIdle();
    assert.equal(inspections.length, 2);
    assert.ok(inspections[0].cache);
    assert.equal(inspections[0].cache, inspections[1].cache);
    await service.refreshLibraries();
    assert.equal(inspections.length, 4);
    assert.notEqual(inspections[0].cache, inspections[2].cache);
    assert.equal(inspections[2].cache, inspections[3].cache);
});

test('scan logs report phases, process load and reuse of parsed feature records', async t => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.setFile('/workspace/active/export.feature', exportFeature('Export'), 1);
    const messages: string[] = [];
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'test', fileSystem, cache: new MemoryCache(), log: message => messages.push(message)
    });
    t.after(() => service.dispose());
    service.startProfile(configuration('active'));
    await service.waitForIdle();
    assert.ok(messages.some(message => /status=phase-completed phase=enumerate/u.test(message)));
    assert.ok(messages.some(message => /status=root-completed configured_root=.*physical_root=.*directories=1 candidates=1/u.test(message)));
    assert.match(messages.at(-1)!, /status=completed phase=save-cache.*cpu_ms=\d+.*rss_mb=\d+.*directories=\d+ sources=1 reads=1 parsed=1 cache_hits=0/u);
    await service.refreshLibraries();
    assert.match(messages.at(-1)!, /status=completed.*sources=1 reads=0 parsed=0 cache_hits=1/u);
});

test('startup exposes cached exports while awaiting fresh verification of user-step libraries', async t => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.setFile('/workspace/active/export.feature', exportFeature('Cached export'), 1);
    fileSystem.setFile('/workspace/active/Steps.bsl', userStep('Compiled step'), 1);
    const cache = new MemoryCache();
    const first = new ProjectDefinitionIndexService({
        parserVersion: 'test', fileSystem, cache,
        resolveUserStepLibrary: async () => ({ status: 'ready', sourceDirectory: '/workspace/active' })
    });
    first.startProfile(configuration('active'));
    await first.waitForIdle();
    first.dispose();
    const enumeration = deferred<void>();
    const cached = deferred<void>();
    fileSystem.blockedDirectory = { path: '/workspace/active', gate: enumeration };
    const second = new ProjectDefinitionIndexService({
        parserVersion: 'test', fileSystem, cache,
        resolveUserStepLibrary: async () => ({ status: 'stale', sourceDirectory: '/workspace/active' })
    });
    t.after(() => { enumeration.resolve(); second.dispose(); });
    second.onDidChangeSnapshot(event => { if (event.reason === 'cache') { cached.resolve(); } });
    second.startProfile(configuration('active'));
    const ready = second.ensureReady();
    await cached.promise;
    assert.deepEqual(second.getSnapshot()!.definitions.map(item => item.template), ['Cached export']);
    enumeration.resolve();
    const complete = await ready;
    assert.equal(complete.definitions.find(item => item.kind === 'userStep')!.userStepLibrary?.status, 'stale');
});

test('discovery adds authored definitions without requiring runtime library roots', async () => {
    const fileSystem = new MemoryFileSystem();
    const watchers = new WatchHarness();
    fileSystem.setFile('/workspace/tests/notes.feature', exportFeature('Authored export'));
    fileSystem.setFile('/workspace/tests/Steps.bsl', userStep('Custom test step'));
    fileSystem.setFile('/workspace/tests/generated/copy.feature', exportFeature('Generated export'));
    const copyPath = '/workspace/tests/.notes.kot-run-12345678-1234-1234-1234-123456789abc.feature';
    fileSystem.setFile(copyPath, exportFeature('Temporary export'));
    const service = createService(fileSystem, { watches: watchers });
    service.startProfile({ ...configuration('active'), libraryRootPaths: [], discoveryRootPaths: ['/workspace/tests'],
        discoveryExcludedPaths: ['/workspace/tests/generated'] });
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()!.definitions.map(item => item.template).sort(), ['Authored export', 'Custom test step']);
    watchers.callbacks.get('/workspace/tests')!.create('/workspace/tests/generated/copy.feature');
    watchers.callbacks.get('/workspace/tests')!.create(copyPath);
    watchers.callbacks.get('/workspace/tests')!.change(copyPath);
    await service.waitForIdle();
    assert.equal(service.getSnapshot()!.definitions.length, 2);
    assert.ok(!fileSystem.fileReads.includes(copyPath));
    service.dispose();
});

test('empty runtime libraries still index local Vanessa libraries and ignore the rest of the distribution', async () => {
    const fileSystem = new MemoryFileSystem();
    const watchers = new WatchHarness();
    const installation = '/workspace/tools/vanessa';
    const library = `${installation}/features/Libraries`;
    const source = `${library}/Drive/TechnicalSteps.feature`;
    fileSystem.setFile(source, exportFeature('Drive export'));
    fileSystem.setFile(`${library}/Drive/CustomSteps.bsl`, userStep('Drive step'));
    fileSystem.setFile(`${installation}/training/Export.feature`, exportFeature('Training export'));
    fileSystem.setFile(`${library}/generated/Export.feature`, exportFeature('Build export'));
    fileSystem.setFile(`${installation}/copy/features/Libraries/Second.feature`, exportFeature('Secondary export'));
    const service = createService(fileSystem, { watches: watchers });
    service.startProfile({ ...configuration('active'), libraryRootPaths: [], discoveryRootPaths: ['/workspace'],
        projectVanessaRoots: [installation, `${installation}/copy`], discoveryExcludedPaths: [`${library}/generated`] });
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()!.definitions.map(item => item.template).sort(), ['Drive export', 'Drive step', 'Secondary export']);
    fileSystem.setFile(source, exportFeature('Updated Drive export'), 2);
    watchers.callbacks.get(path.join(installation, 'features', 'Libraries'))!.change(source);
    await service.waitForIdle();
    assert.ok(service.getSnapshot()!.definitions.some(item => item.template === 'Updated Drive export'));
    service.dispose();
});

test('reuses exact cached records and reads only changed files', async () => {
    const fileSystem = new MemoryFileSystem();
    const featurePath = '/workspace/active/export.feature';
    const bslPath = '/workspace/active/UserSteps.bsl';
    fileSystem.setFile(featurePath, exportFeature('Cached export'), 10);
    fileSystem.setFile(bslPath, userStep('И живой шаг'), 20);
    const cache = new MemoryCache();
    const first = createService(fileSystem, { cache });
    first.startProfile(configuration('active'));
    await first.waitForIdle();
    const cachedFeature = first.getSnapshot()?.files.get(localFileUri("/workspace/active/export.feature"));
    assert.ok(cachedFeature);
    first.dispose();

    cache.records = [cachedFeature];
    fileSystem.fileReads.length = 0;
    const second = createService(fileSystem, { cache });
    second.startProfile(configuration('active'));
    await second.waitForIdle();

    assert.deepEqual(fileSystem.fileReads, [bslPath]);
    assert.deepEqual(second.getSnapshot()?.definitions.map(item => item.template), [
        'Cached export',
        'И живой шаг'
    ]);
    assert.equal(cache.saves >= 2, true);
});

test('routes an open file from an external configured library to its workspace profile', async () => {
    const fileSystem = new MemoryFileSystem();
    const root = '/external/vanessa/features/Libraries';
    const featurePath = `${root}/Drive/exports.feature`;
    fileSystem.setFile(featurePath, exportFeature('External export'), 1);
    const service = createService(fileSystem);
    service.startProfile(configuration('active', root));
    await service.waitForIdle();

    const snapshot = await service.ensureReady(localFileUri(featurePath));

    assert.equal(snapshot.workspaceFolderUri, localFileUri("/workspace"));
    assert.deepEqual(snapshot.definitions.map(item => item.template), ['External export']);
});

test('only KOT drafts in the temp directory inherit a single project, without becoming library sources', async t => {
    const fileSystem = new MemoryFileSystem();
    const service = createService(fileSystem);
    t.after(() => service.dispose());
    fileSystem.setFile('/workspace/active/exports.feature', exportFeature('Project export'));
    const draft = path.join('kot-vanessa-draft-Abc123', 'draft.feature');
    const resource = localFileUri(path.join(os.tmpdir(), draft));
    service.startProfile(configuration('active'));
    const snapshot = await service.ensureReady(resource);
    assert.equal(service.getSnapshot(localFileUri(path.join(await fs.realpath(os.tmpdir()), draft))), snapshot);
    assert.equal(service.getSnapshot(localFileUri(path.join(os.tmpdir(), 'external', draft))), null);
    assert.equal(service.getSnapshot(localFileUri(path.join(os.tmpdir(), 'external', 'draft.feature'))), null);
    assert.equal(service.getSnapshot(resource.replace('file:', 'untitled:')), null);
    assert.deepEqual(snapshot.definitions.map(item => item.template), ['Project export']);
    assert.equal(fileSystem.fileReads.some(file => file.endsWith('draft.feature')), false);
    service.startProfile({ ...configuration('other', '/other/lib'), workspaceFolderPath: '/other', workspaceFolderUri: localFileUri('/other') });
    assert.equal(service.getSnapshot(resource), null);
    await assert.rejects(service.ensureReady(resource), /No project definition configuration/);
});

test('routes a restored compiled feature in an external FeatureFolder while project configuration loads', async t => {
    const fileSystem = new MemoryFileSystem();
    const library = '/workspace/b/library';
    const output = '/external/generated';
    const feature = `${output}/model-id/part-1/built.feature`;
    fileSystem.setFile(`${library}/exports.feature`, exportFeature('Project B export'));
    fileSystem.setFile(feature, exportFeature('Generated feature'));
    const watches = new WatchHarness();
    const loaded = deferred<readonly ProjectDefinitionIndexConfiguration[]>();
    const service = new ProjectDefinitionIndexService({
        fileSystem, parserVersion: 'parser-v1', watch: watches.watch, loadConfigurations: () => loaded.promise
    });
    t.after(() => service.dispose());
    const resource = localFileUri(feature).replace(/^(file:\/\/\/[a-z]):(?=\/)/iu, '$1%3A');
    const snapshotPromise = service.ensureReady(resource);
    loaded.resolve([
        { ...configuration('a', '/workspace/a/library'), workspaceFolderPath: '/workspace/a', workspaceFolderUri: localFileUri('/workspace/a') },
        { ...configuration('b', library), workspaceFolderPath: '/workspace/b', workspaceFolderUri: localFileUri('/workspace/b'), compiledFeatureFolderPath: output }
    ]);
    const snapshot = await snapshotPromise;
    assert.equal(snapshot.profileId, 'b');
    assert.equal(service.getSnapshot(resource), snapshot);
    assert.deepEqual(snapshot.definitions.map(item => item.template), ['Project B export']);
    assert.equal(fileSystem.directoryReads.includes(output), false);
    assert.equal(watches.callbacks.has(output), false);
});

test('routes the physical path of an external compiler output directory through a configured alias', async t => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.setRealpathAlias('/alias/generated', '/physical/generated');
    const service = createService(fileSystem);
    t.after(() => service.dispose());
    service.startProfile({ ...configuration('active'), compiledFeatureFolderPath: '/alias/generated' });
    const snapshot = await service.ensureReady(localFileUri('/physical/generated/built.feature'));
    assert.equal(snapshot.profileId, 'active');
});

test('prefers workspace ownership over another workspace configured library root', async () => {
    const fileSystem = new MemoryFileSystem();
    const service = createService(fileSystem);
    service.startProfile({
        ...configuration('workspace-a', '/workspace/a/libraries'),
        workspaceFolderPath: '/workspace/a',
        workspaceFolderUri: localFileUri("/workspace/a")
    });
    service.startProfile({
        ...configuration('workspace-b', '/workspace/a/features'),
        workspaceFolderPath: '/workspace/b',
        workspaceFolderUri: localFileUri("/workspace/b")
    });
    await service.waitForIdle();

    const snapshot = await service.ensureReady(localFileUri("/workspace/a/features/open.feature"));

    assert.equal(snapshot.profileId, 'workspace-a');
});

test('matches case-only aliases of a Windows workspace URI', async () => {
    const fileSystem = new MemoryFileSystem();
    const service = createService(fileSystem);
    service.startProfile({
        ...configuration('windows', '/workspace/windows-libraries'),
        workspaceFolderPath: 'C:\\Workspace',
        workspaceFolderUri: 'file:///C:/Workspace'
    });
    await service.waitForIdle();

    const snapshot = await service.ensureReady('file:///c:/workspace/features/open.feature');

    assert.equal(snapshot.profileId, 'windows');
});

test('routes a physical library file when its configured root is a filesystem alias', async () => {
    const fileSystem = new MemoryFileSystem();
    const aliasRoot = '/alias/libraries';
    const physicalRoot = '/physical/libraries';
    fileSystem.setRealpathAlias(aliasRoot, physicalRoot);
    const service = createService(fileSystem);
    service.startProfile(configuration('active', aliasRoot));
    await service.waitForIdle();

    const snapshot = await service.ensureReady(localFileUri("/physical/libraries/Drive/open.feature"));

    assert.equal(snapshot.profileId, 'active');
});

test('cancels canonical library routing without waiting for a blocked realpath', async () => {
    const fileSystem = new MemoryFileSystem();
    const service = createService(fileSystem);
    service.startProfile(configuration('active', '/alias/libraries'));
    await service.waitForIdle();
    const gate = deferred<void>();
    const resourcePath = '/physical/libraries/Drive/open.feature';
    fileSystem.blockedRealpath = { path: resourcePath, gate };
    const listeners = new Set<() => void>();
    const token = {
        isCancellationRequested: false,
        onCancellationRequested(listener: () => void) {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
        }
    };

    const ready = service.ensureReady(`file://${resourcePath}`, token);
    token.isCancellationRequested = true;
    for (const listener of [...listeners]) {
        listener();
    }
    const outcome = await Promise.race([
        ready.then(() => 'resolved', error => error instanceof Error ? error.message : String(error)),
        new Promise<string>(resolve => setImmediate(() => resolve('still waiting')))
    ]);
    gate.resolve();
    await ready.catch(() => undefined);

    assert.match(outcome, /cancelled/i);
});

test('watcher create, change, and delete update only the affected source file', async () => {
    const fileSystem = new MemoryFileSystem();
    const watches = new WatchHarness();
    const root = '/workspace/active';
    const firstPath = `${root}/one.feature`;
    const secondPath = `${root}/two.feature`;
    fileSystem.setFile(firstPath, exportFeature('First'), 1);
    const service = createService(fileSystem, { watches });
    service.startProfile(configuration('active', root));
    await service.waitForIdle();
    const callbacks = watches.callbacks.get(root);
    assert.ok(callbacks);

    fileSystem.setFile(firstPath, exportFeature('Changed'), 2);
    callbacks.change(firstPath);
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['Changed']);

    fileSystem.setFile(secondPath, exportFeature('Created'), 3);
    callbacks.create(secondPath);
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['Changed', 'Created']);

    fileSystem.deleteFile(firstPath);
    callbacks.delete(firstPath);
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['Created']);
    assert.equal(fileSystem.fileReads.filter(item => item === secondPath).length, 1);
});

test('scan and watcher retain the configured navigable alias while deduplicating physical files', async () => {
    const fileSystem = new MemoryFileSystem();
    const watches = new WatchHarness();
    const aliasRoot = '/alias/libraries';
    const physicalRoot = '/physical/libraries';
    const aliasFile = `${aliasRoot}/Drive/WaitWindowReadyForInput.feature`;
    const physicalFile = `${physicalRoot}/Drive/WaitWindowReadyForInput.feature`;
    fileSystem.setRealpathAlias(aliasRoot, physicalRoot);
    fileSystem.setRealpathAlias(aliasFile, physicalFile);
    fileSystem.setFile(physicalFile, exportFeature('Window is ready'), 1);
    const service = createService(fileSystem, { watches });
    service.startProfile(configuration('active', aliasRoot));
    await service.waitForIdle();

    assert.equal(service.getSnapshot()?.definitions.length, 1);
    assert.equal(service.getSnapshot()?.definitions[0].definitionLocation?.uri, localFileUri("/alias/libraries/Drive/WaitWindowReadyForInput.feature"));
    const callbacks = watches.callbacks.get(aliasRoot);
    assert.ok(callbacks);

    fileSystem.setFile(physicalFile, exportFeature('Window is ready after save'), 2);
    callbacks.change(aliasFile);
    await service.waitForIdle();

    assert.deepEqual(
        service.getSnapshot()?.definitions.map(item => item.template),
        ['Window is ready after save']
    );
    assert.deepEqual(
        [...(service.getSnapshot()?.files.keys() ?? [])],
        [localFileUri("/alias/libraries/Drive/WaitWindowReadyForInput.feature")]
    );
});

test('watcher delete removes a scanned file reached through another filesystem alias', async () => {
    const fileSystem = new MemoryFileSystem();
    const watches = new WatchHarness();
    const aliasRoot = '/alias/libraries';
    const physicalRoot = '/physical/libraries';
    const aliasFile = `${aliasRoot}/Drive/WaitWindowReadyForInput.feature`;
    const physicalFile = `${physicalRoot}/Drive/WaitWindowReadyForInput.feature`;
    fileSystem.setRealpathAlias(aliasRoot, physicalRoot);
    fileSystem.setFile(physicalFile, exportFeature('Window is ready'), 1);
    const service = createService(fileSystem, { watches });
    service.startProfile(configuration('active', aliasRoot));
    await service.waitForIdle();

    const callbacks = watches.callbacks.get(aliasRoot);
    assert.ok(callbacks);
    fileSystem.deleteFile(physicalFile);
    callbacks.delete(aliasFile);
    await service.waitForIdle();

    assert.equal(service.getSnapshot()?.definitions.length, 0);
    assert.equal(service.getSnapshot()?.files.size, 0);
});

test('stale watcher delete reindexes an export feature that already exists again', async () => {
    const fileSystem = new MemoryFileSystem();
    const watches = new WatchHarness();
    const root = '/workspace/active';
    const featurePath = `${root}/exports.feature`;
    fileSystem.setFile(featurePath, exportFeature('Before atomic save'), 1);
    const service = createService(fileSystem, { watches });
    service.startProfile(configuration('active', root));
    await service.waitForIdle();

    const callbacks = watches.callbacks.get(root);
    assert.ok(callbacks);

    fileSystem.setFile(featurePath, exportFeature('After atomic save'), 2);
    callbacks.delete(featurePath);
    await service.waitForIdle();

    assert.deepEqual(
        service.getSnapshot()?.definitions.map(item => item.template),
        ['After atomic save']
    );
    assert.equal(service.getSnapshot()?.files.size, 1);
});

test('profile changes dispose old watchers and suppress stale completed scans', async () => {
    const fileSystem = new MemoryFileSystem();
    const watches = new WatchHarness();
    const gate = deferred<void>();
    fileSystem.blockedDirectory = { path: '/workspace/profile-a', gate };
    fileSystem.setFile('/workspace/profile-a/a.feature', exportFeature('Old profile'), 1);
    fileSystem.setFile('/workspace/profile-b/b.feature', exportFeature('New profile'), 1);
    const service = createService(fileSystem, { watches });

    service.startProfile(configuration('profile-a'));
    service.startProfile(configuration('profile-b'));
    gate.resolve();
    await service.waitForIdle();

    assert.equal(service.getSnapshot()?.profileId, 'profile-b');
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['New profile']);
    assert.equal(watches.disposed.includes('/workspace/profile-a'), true);
});

test('bounds directory and source reads and never reads binary EPFs', async () => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.delay = true;
    for (let index = 0; index < 8; index++) {
        fileSystem.setFile(`/workspace/active/lib-${index}/step-${index}.feature`, exportFeature(`Step ${index}`), index + 1);
    }
    fileSystem.setFile('/workspace/active/step_definitions/OnlyBinary.epf', 'binary', 20);
    fileSystem.setFile('/workspace/active/step_definitions/HasSource.epf', 'binary', 20);
    fileSystem.setFile(
        '/workspace/active/step_definitions-src/HasSource/Module.bsl',
        userStep('И исходный шаг'),
        21
    );
    const service = createService(fileSystem, { concurrency: 2 });
    service.startProfile(configuration('active'));
    await service.waitForIdle();

    assert.equal(fileSystem.maxDirectoryReads <= 2, true);
    assert.equal(fileSystem.maxFileReads <= 2, true);
    assert.equal(fileSystem.fileReads.some(item => item.endsWith('.epf')), false);
    const binaryWarnings = service.getSnapshot()?.warnings.filter(item => /binary-only/i.test(item.message));
    assert.equal(binaryWarnings?.length, 1);
    assert.match(binaryWarnings?.[0].message ?? '', /1 binary-only/i);
});

test('dispose cancels work, disposes watchers, and prevents later publication', async () => {
    const fileSystem = new MemoryFileSystem();
    const watches = new WatchHarness();
    const gate = deferred<void>();
    fileSystem.blockedDirectory = { path: '/workspace/active', gate };
    fileSystem.setFile('/workspace/active/a.feature', exportFeature('Late'), 1);
    const service = createService(fileSystem, { watches });
    let changes = 0;
    service.onDidChangeSnapshot(() => { changes += 1; });
    service.startProfile(configuration('active'));
    service.dispose();
    gate.resolve();
    await service.waitForIdle();

    assert.equal(service.getSnapshot(), null);
    assert.equal(changes, 0);
    assert.equal(watches.disposed.includes('/workspace/active'), true);
});

test('start schedules configuration loading without waiting for it', async () => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.setFile('/workspace/active/a.feature', exportFeature('Started'), 1);
    const loading = deferred<readonly ProjectDefinitionIndexConfiguration[]>();
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'parser-v1',
        fileSystem,
        cache: new MemoryCache(),
        loadConfigurations: () => loading.promise
    });

    assert.equal(service.start(), undefined);
    assert.equal(service.getSnapshot(), null);
    loading.resolve([configuration('active')]);
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['Started']);
});

test('ensureReady waits for the initial profile configuration already loading in the background', async () => {
    const fileSystem = new MemoryFileSystem();
    const featurePath = '/workspace/active/a.feature';
    fileSystem.setFile(featurePath, exportFeature('Ready after profile load'), 1);
    const loading = deferred<readonly ProjectDefinitionIndexConfiguration[]>();
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'parser-v1',
        fileSystem,
        cache: new MemoryCache(),
        loadConfigurations: () => loading.promise
    });
    let settled = false;

    service.start();
    const ready = service.ensureReady(localFileUri(featurePath)).then(
        snapshot => ({ snapshot }),
        error => ({ error })
    ).finally(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));

    const settledBeforeProfileLoaded = settled;
    loading.resolve([configuration('active')]);
    const result = await ready;
    await service.waitForIdle();
    service.dispose();

    assert.equal(settledBeforeProfileLoaded, false);
    if ('error' in result) {
        throw result.error;
    }
    assert.deepEqual(
        result.snapshot.definitions.map(item => item.template),
        ['Ready after profile load']
    );
});

test('configuration changes reload the latest active profile without restarting the service', async () => {
    const fileSystem = new MemoryFileSystem();
    fileSystem.setFile('/workspace/initial/initial.feature', exportFeature('Initial profile'), 1);
    fileSystem.setFile('/workspace/stale/stale.feature', exportFeature('Stale profile'), 1);
    fileSystem.setFile('/workspace/current/current.feature', exportFeature('Current profile'), 1);
    const staleLoad = deferred<readonly ProjectDefinitionIndexConfiguration[]>();
    const currentLoad = deferred<readonly ProjectDefinitionIndexConfiguration[]>();
    let loadCount = 0;
    let configurationsChanged: (() => void) | undefined;
    let subscriptionDisposed = false;
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'parser-v1',
        fileSystem,
        cache: new MemoryCache(),
        loadConfigurations: () => {
            loadCount += 1;
            if (loadCount === 1) {
                return Promise.resolve([configuration('initial')]);
            }
            return loadCount === 2 ? staleLoad.promise : currentLoad.promise;
        },
        watchConfigurations: listener => {
            configurationsChanged = listener;
            return { dispose: () => { subscriptionDisposed = true; } };
        }
    });

    service.start();
    await service.waitForIdle();
    assert.equal(service.getSnapshot()?.profileId, 'initial');
    assert.equal(typeof configurationsChanged, 'function');

    configurationsChanged?.();
    configurationsChanged?.();
    currentLoad.resolve([configuration('current')]);
    staleLoad.resolve([configuration('stale')]);
    await service.waitForIdle();

    assert.equal(service.getSnapshot()?.profileId, 'current');
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['Current profile']);
    service.dispose();
    assert.equal(subscriptionDisposed, true);
});

test('ensureReady observes caller cancellation without publishing a partial snapshot', async () => {
    const fileSystem = new MemoryFileSystem();
    const gate = deferred<void>();
    fileSystem.blockedDirectory = { path: '/workspace/active', gate };
    fileSystem.setFile('/workspace/active/a.feature', exportFeature('Eventually ready'), 1);
    const service = createService(fileSystem);
    const listeners = new Set<() => void>();
    const token = {
        isCancellationRequested: false,
        onCancellationRequested(listener: () => void) {
            listeners.add(listener);
            return { dispose: () => listeners.delete(listener) };
        }
    };
    service.startProfile(configuration('active'));
    const ready = service.ensureReady(undefined, token);
    token.isCancellationRequested = true;
    for (const listener of [...listeners]) {
        listener();
    }

    await assert.rejects(ready, /cancelled/i);
    assert.equal(service.getSnapshot(), null);
    gate.resolve();
    await service.waitForIdle();
    assert.deepEqual(service.getSnapshot()?.definitions.map(item => item.template), ['Eventually ready']);
});

test('persistent cache round-trips valid records and rejects incompatible or malformed data', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'project-definition-cache-'));
    try {
        const cache = new ProjectDefinitionCache(directory);
        const fileRecord: ProjectDefinitionFileRecord = {
            uri: localFileUri("/workspace/a.feature"),
            size: 10,
            mtimeMs: 20,
            parserVersion: 'parser-v1',
            definitions: [{
                id: 'export:a',
                kind: 'exportScenario',
                template: 'window "Name" is ready',
                normalizedTemplate: 'window "Name" is ready',
                language: 'en',
                parameters: [],
                usageExample: 'Then window "Main" is ready',
                sourceLabel: 'Project exports'
            }],
            warnings: []
        };
        await cache.save('configuration-a', 'parser-v1', [fileRecord]);

        const loaded = await cache.load('configuration-a', 'parser-v1');
        assert.equal(loaded?.length, 1);
        assert.equal(loaded?.[0].definitions[0].usageExample, 'Then window "Main" is ready');
        assert.equal(await cache.load('configuration-b', 'parser-v1'), null);
        assert.equal(await cache.load('configuration-a', 'parser-v2'), null);
        assert.equal(parseProjectDefinitionCache('{bad json', 'configuration-a', 'parser-v1'), null);
        assert.equal(parseProjectDefinitionCache(JSON.stringify({ schemaVersion: 1 }), 'configuration-a', 'parser-v1'), null);
        assert.equal(parseProjectDefinitionCache(JSON.stringify({
            schemaVersion: 1,
            configurationIdentity: 'configuration-a',
            parserVersion: 'parser-v1',
            records: [{
                ...fileRecord,
                definitions: [{ ...fileRecord.definitions[0], usageExample: 42 }]
            }]
        }), 'configuration-a', 'parser-v1'), null);
    } finally {
        await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test('a full library refresh replaces files removed and added by a branch change', async () => {
    const files=new MemoryFileSystem();files.setFile('/workspace/active/old.feature',exportFeature('Old branch'),1);
    const service=createService(files);service.startProfile(configuration('active'));await service.waitForIdle();
    files.deleteFile('/workspace/active/old.feature');files.setFile('/workspace/active/new.feature',exportFeature('New branch'),2);
    await service.refreshLibraries();
    assert.deepEqual([...service.getSnapshot()!.files.keys()],[localFileUri("/workspace/active/new.feature")]);service.dispose();
});

test('reloading an unchanged profile replaces the cached branch inventory and updates retained sources', async t => {
    const files = new MemoryFileSystem();
    const config = configuration('active');
    files.setFile('/workspace/active/removed.feature', exportFeature('Removed export'), 1);
    files.setFile('/workspace/active/retained.feature', exportFeature('Before checkout'), 1);
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'branch-test', fileSystem: files, cache: new MemoryCache(),
        loadConfigurations: async () => [config]
    });
    t.after(() => service.dispose());
    service.start();
    await service.waitForIdle();
    assert.equal(service.getSnapshot()!.definitions.length, 2);
    files.deleteFile('/workspace/active/removed.feature');
    files.setFile('/workspace/active/retained.feature', exportFeature('After checkout'), 2);
    files.setFile('/workspace/active/added.feature', exportFeature('Added export'), 2);
    files.setFile('/workspace/active/AddedSteps.bsl', userStep('Added user step'), 2);
    await service.reloadConfigurations();
    await service.waitForIdle();
    const snapshot = await service.ensureReady();
    assert.deepEqual(snapshot.definitions.map(item => item.template).sort(),
        ['Added export', 'Added user step', 'After checkout']);
    assert.equal(snapshot.files.has(localFileUri('/workspace/active/removed.feature')), false);
    assert.equal(snapshot.profileId, 'active');
});

test('a caller waiting for definitions follows a checkout to the new scan', async t => {
    const files = new MemoryFileSystem();
    const firstGate = deferred<void>();
    const nextGate = deferred<void>();
    files.blockedDirectory = { path: '/workspace/active', gate: firstGate };
    files.setFile('/workspace/active/export.feature', exportFeature('Old branch'), 1);
    const service = createService(files);
    t.after(() => { firstGate.resolve(); nextGate.resolve(); service.dispose(); });
    service.startProfile(configuration('active'));
    let settled = false;
    const ready = service.ensureReady().then(snapshot => ({ snapshot }), error => ({ error }))
        .finally(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    files.blockedDirectory = { path: '/workspace/active', gate: nextGate };
    files.setFile('/workspace/active/export.feature', exportFeature('Current branch'), 2);
    service.startProfile(configuration('active'));
    firstGate.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    nextGate.resolve();
    const result = await ready;
    if ('error' in result) { throw result.error; }
    assert.deepEqual(result.snapshot.definitions.map(item => item.template), ['Current branch']);
});

test('a branch reload does not republish old exports from the startup cache', async t => {
    const files = new MemoryFileSystem();
    const config = configuration('active');
    files.setFile('/workspace/active/old.feature', exportFeature('Old branch'), 1);
    const service = new ProjectDefinitionIndexService({
        parserVersion: 'branch-test', fileSystem: files, cache: new MemoryCache(),
        loadConfigurations: async () => [config]
    });
    const gate = deferred<void>();
    t.after(() => { gate.resolve(); service.dispose(); });
    service.start();
    await service.waitForIdle();
    let cachePublished = false;
    service.onDidChangeSnapshot(event => { if (event.reason === 'cache') { cachePublished = true; } });
    files.deleteFile('/workspace/active/old.feature');
    files.setFile('/workspace/active/new.feature', exportFeature('New branch'), 2);
    files.blockedDirectory = { path: '/workspace/active', gate };
    await service.reloadConfigurations();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cachePublished, false);
    assert.equal(service.getSnapshot(), null);
    gate.resolve();
    const snapshot = await service.ensureReady();
    assert.deepEqual(snapshot.definitions.map(item => item.template), ['New branch']);
});
