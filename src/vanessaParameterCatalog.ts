import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { VANESSA_PARAMETER_CATALOG, VANESSA_PARAMETER_CATALOG_VERSION } from './vanessaParameterCatalog.generated';
import { parseVanessaParameterDocumentation, parseVanessaParameterSources, parseVanessaParameterSourceVersion, type VanessaParameterDefinition } from './vanessaParameterParser';
import { getVanessaParameterAliases } from './vanessaLaunchJson';
import { extractVanessaVersionFromChangelog, normalizeVanessaVersion } from './vanessaVersion';
import { resolveWorkspaceOwnedPath } from './workspaceArtifactPath';
import { getVanessaParameterPathField } from './yamlParameterPaths';
import { fetchHttpsBytes } from './stepCatalogHttp';

export interface VanessaParameterCatalogSnapshot {
    definitions: readonly VanessaParameterDefinition[];
    authoritative: boolean;
    version?: string;
    source?: 'sources' | 'online' | 'local' | 'documentation' | 'bundled';
}

export interface VanessaParameterCatalogOptions {
    readonly mode: 'online' | 'offline';
    readonly cacheDirectory: string;
    readonly fallbackVersion?: string;
    readonly cachedOnly?: boolean;
    readonly exportSources?: (epf: string, read: (source: string) => Promise<VanessaParameterCatalogSnapshot | undefined>) =>
        Promise<VanessaParameterCatalogSnapshot | undefined>;
    readonly fetch?: typeof fetchHttpsBytes;
}

const pendingCatalogs = new Map<string, Promise<VanessaParameterCatalogSnapshot | undefined>>();
const valueKinds = new Set(['boolean', 'number', 'string', 'array', 'object', 'unknown']);

function readCatalog(text: string, source: 'online' | 'local', expectedVersion?: string): VanessaParameterCatalogSnapshot {
    const catalog = JSON.parse(text);
    if (catalog?.schemaVersion !== 1 || typeof catalog.vanessaVersion !== 'string' ||
        normalizeVanessaVersion(catalog.vanessaVersion) !== catalog.vanessaVersion ||
        expectedVersion && expectedVersion !== catalog.vanessaVersion ||
        !Array.isArray(catalog.definitions) || !catalog.definitions.length ||
        !catalog.definitions.every((row: VanessaParameterDefinition) => row && typeof row.key === 'string' && row.key.trim() &&
            Array.isArray(row.aliases) && row.aliases.every(alias => typeof alias === 'string' && alias.trim()) &&
            typeof row.value === 'string' && valueKinds.has(row.valueKind) && typeof row.description === 'string') ||
        new Set(catalog.definitions.map((row: VanessaParameterDefinition) => row.key.toLowerCase())).size !== catalog.definitions.length) {
        throw new Error('Invalid or incompatible Vanessa parameter catalog.');
    }
    return { definitions: catalog.definitions, authoritative: true, version: catalog.vanessaVersion, source };
}

async function cachedCatalog(file: string, source: 'online' | 'local', version: string | undefined, cachedOnly: boolean | undefined,
    generate: () => Promise<string | undefined>): Promise<VanessaParameterCatalogSnapshot | undefined> {
    const cached = await fs.readFile(file, 'utf8').then(text => readCatalog(text, source, version)).catch(() => undefined);
    if (cached || cachedOnly) { return cached; }
    let pending = pendingCatalogs.get(file);
    if (!pending) {
        pending = (async () => {
            const text = await generate();
            if (!text) { return; }
            const snapshot = readCatalog(text, source, version);
            const temporary = `${file}.${randomUUID()}.tmp`;
            try {
                await fs.mkdir(path.dirname(file), { recursive: true });
                await fs.writeFile(temporary, text, { flag: 'wx' });
                await fs.rename(temporary, file);
            } catch { /* A read-only cache does not prevent using a verified catalog. */ }
            finally { await fs.rm(temporary, { force: true }).catch(() => undefined); }
            return snapshot;
        })().catch(() => undefined).finally(() => pendingCatalogs.delete(file));
        pendingCatalogs.set(file, pending);
    }
    return pending;
}

async function readSourceCatalog(source: string, documentation: string): Promise<VanessaParameterCatalogSnapshot | undefined> {
    try {
        const [object, form] = await Promise.all([
            fs.readFile(path.join(source, 'Ext/ObjectModule.bsl'), 'utf8'),
            fs.readFile(path.join(source, 'Forms/УправляемаяФорма/Ext/Form/Module.bsl'), 'utf8')
        ]);
        const definitions = parseVanessaParameterSources(object, form, documentation);
        if (definitions.length) {
            return { definitions, version: parseVanessaParameterSourceVersion(object), authoritative: true, source: 'sources' };
        }
    } catch (error) {
        if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; }
    }
}

async function epfDigest(epf: string): Promise<string> {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(epf)) { hash.update(chunk); }
    return hash.digest('hex');
}

async function loadConfiguredCatalog(root: string, epf: string, documentation: string, version: string | undefined,
    options: VanessaParameterCatalogOptions): Promise<VanessaParameterCatalogSnapshot | undefined> {
    if (options.mode === 'online') {
        if (!version) { return; }
        return cachedCatalog(path.join(options.cacheDirectory, 'online', `${version}.json`), 'online', version, options.cachedOnly, async () => {
            const url = new URL(`https://raw.githubusercontent.com/alexiosus/KOTfor1C/step-catalogs/${version}/parameters.json`);
            const response = await (options.fetch ?? fetchHttpsBytes)(url, { maxBytes: 1024 * 1024, signal: AbortSignal.timeout(4000) });
            return response.status === 200 ? new TextDecoder().decode(response.body) : undefined;
        });
    }
    if (!root) { return; }
    const digest = await epfDigest(epf).catch(() => undefined);
    if (!digest) { return; }
    return cachedCatalog(path.join(options.cacheDirectory, 'local', `${digest}.json`), 'local', undefined, options.cachedOnly, async () => {
        const snapshot = await options.exportSources?.(epf, source => readSourceCatalog(source, documentation));
        if (!snapshot?.version || await epfDigest(epf) !== digest) { return; }
        return JSON.stringify({ schemaVersion: 1, vanessaVersion: snapshot.version, definitions: snapshot.definitions });
    });
}

export function createVanessaParameterFieldDefinitions(definitions: readonly VanessaParameterDefinition[], authoritative = false) {
    const names = (entry: VanessaParameterDefinition) => [...new Set([entry.key, ...entry.aliases, ...getVanessaParameterAliases(entry.key),
        ...getVanessaParameterAliases(entry.key.split('.').at(-1)!), ...entry.aliases.flatMap(alias => getVanessaParameterAliases(alias.split('.').at(-1)!))])];
    const available = new Set(definitions.flatMap(names).map(key => key.toLocaleLowerCase()));
    // Release documentation can omit valid settings. Keep hints for stored rows without claiming support.
    const missing = VANESSA_PARAMETER_CATALOG.filter(entry => !names(entry).some(key => available.has(key.toLocaleLowerCase())));
    const fields = [...definitions, ...missing].map((entry, index) => ({
        keys: names(entry), keyOptions: [...new Set([entry.key, ...entry.aliases, ...getVanessaParameterAliases(entry.key)])],
        valueKind: entry.valueKind, aliases: entry.aliases,
        pathField: getVanessaParameterPathField(entry.key, entry.valueKind),
        description: entry.description === (entry.aliases[0] ?? entry.key)
            ? VANESSA_PARAMETER_CATALOG.find(known => known.key === entry.key)?.description ?? entry.description : entry.description,
        availability: !authoritative ? 'unverified' as const : index < definitions.length ? 'supported' as const : 'unsupported' as const
    }));
    const kinds = new Map<string, Set<string>>();
    for (const entry of fields) {
        for (const key of entry.keys) {
            const set = kinds.get(key.toLocaleLowerCase()) ?? new Set(); set.add(entry.valueKind); kinds.set(key.toLocaleLowerCase(), set);
        }
    }
    return fields.map(entry => ({ ...entry, keys: entry.keys.filter(key => kinds.get(key.toLocaleLowerCase())!.size === 1) }));
}

/** Prefer local BSL sources. Export the binary only through an explicitly supplied offline exporter. */
export async function loadVanessaParameterCatalogSnapshot(folder: string, workspaceRoot?: string | null,
    options?: VanessaParameterCatalogOptions): Promise<VanessaParameterCatalogSnapshot> {
    if (workspaceRoot && folder) { folder = resolveWorkspaceOwnedPath(workspaceRoot, folder) ?? ''; }
    const isEpf = /\.epf$/iu.test(folder);
    const root = isEpf ? path.dirname(folder) : folder;
    const [documentation, changelog] = root ? await Promise.all([
        fs.readFile(path.join(root, 'docs/JsonParams/JsonParamsRU.md'), 'utf8').catch(() => ''),
        fs.readFile(path.join(root, 'docs/Changelog.md'), 'utf8').catch(() => '')
    ]) : ['', ''];
    const version = extractVanessaVersionFromChangelog(changelog) ?? undefined;
    if (root) {
        for (const source of [root, path.join(root, 'VanessaAutomation')]) {
            const snapshot = await readSourceCatalog(source, documentation);
            if (snapshot) { return snapshot; }
        }
    }
    if (options) {
        const snapshot = await loadConfiguredCatalog(root, isEpf ? folder : path.join(root, 'vanessa-automation.epf'), documentation,
            version ?? normalizeVanessaVersion(options.fallbackVersion ?? '') ?? undefined, options);
        if (snapshot) { return snapshot; }
    }
    if (root) {
        for (const language of ['RU', 'EN']) {
            try {
                const text = language === 'RU' ? documentation : await fs.readFile(path.join(root, 'docs/JsonParams/JsonParamsEN.md'), 'utf8');
                const entries = parseVanessaParameterDocumentation(text).map(entry => {
                    const matches = VANESSA_PARAMETER_CATALOG.filter(known => [known.key, ...known.aliases].some(key =>
                        [entry.key, ...entry.aliases].some(name => name.toLocaleLowerCase() === key.toLocaleLowerCase() || name.toLocaleLowerCase() === key.split('.').at(-1)!.toLocaleLowerCase())));
                    const known = matches.length === 1 ? matches[0] : undefined;
                    return known ? { ...known, value: version === VANESSA_PARAMETER_CATALOG_VERSION ? known.value : '',
                        description: entry.description } : entry;
                });
                if (entries.length) {
                    return { definitions: [...new Map(entries.map(entry => [entry.key, entry])).values()], authoritative: false,
                        source: 'documentation', ...(version ? { version } : {}) };
                }
            } catch (error) {
                if (!['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) { throw error; }
            }
        }
    }
    return { definitions: VANESSA_PARAMETER_CATALOG, authoritative: false, source: 'bundled', version: VANESSA_PARAMETER_CATALOG_VERSION };
}

export async function loadVanessaParameterCatalog(folder: string): Promise<readonly VanessaParameterDefinition[]> {
    return (await loadVanessaParameterCatalogSnapshot(folder)).definitions;
}
