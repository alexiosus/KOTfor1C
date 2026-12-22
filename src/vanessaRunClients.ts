import { normalizeInfobaseConnectionIdentity } from './oneCInfobaseConnection';
import { debugSettingContainers, validateVanessaDebugClientSelection, type VanessaDebugClient } from './vanessaDebugClients';
import { getVanessaParameterAliases, type JsonValue } from './vanessaLaunchJson';
import { isMaskedVanessaPassword, matchesVanessaClientSettings, parseVanessaClientLaunchSettings, prepareVanessaClientProfile,
    sameVanessaClientProfile, type VanessaClientProfile, type VanessaRuntimeClients } from './vanessaControlClients';

const lower = (name: string) => name.trim().toLowerCase();
const service = (name: string) => ['этот клиент', 'this client'].includes(lower(name));
const aliases = (name: string) => new Set(getVanessaParameterAliases(name).map(lower));
const clientLists = aliases('datatestclients');
const connections = new Set([...aliases('PathToInfobase'), 'launchdbfolder', 'testclientdbpath', 'infobasepath', 'testclientdb']);
const invalid = () => new Error('Invalid SPPR test client settings.');
const localHosts = new Set(['localhost', '127.0.0.1', '::1']);
const computerIdentity = (name: string) => localHosts.has(lower(name)) ? 'localhost' : lower(name);

export class VanessaRunClientPortConflictError extends Error {
    constructor(readonly clientName: string, readonly port: number, readonly profileName: string) {
        super(`Port ${port} for test client "${clientName}" is also assigned to connected Vanessa client "${profileName}".`);
    }
}

/** Keep credentials and client paths out of the general settings preview and settings API. */
export function readRunClients(parameters: string, target: string) {
    const json: JsonValue = JSON.parse(parameters);
    if (!json || typeof json !== 'object' || Array.isArray(json)) { throw invalid(); }
    let rows: JsonValue[] | undefined;
    for (const section of debugSettingContainers(json)) {
        for (const [key, value] of Object.entries(section)) {
            if (clientLists.has(lower(key))) {
                if (rows || !Array.isArray(value)) { throw invalid(); }
                rows = value;
                delete section[key];
            } else if (connections.has(lower(key))) { delete section[key]; }
        }
    }
    const identities = new Set<string>();
    const clients = (rows ?? []).map((row, index): VanessaDebugClient => {
        if (!row || typeof row !== 'object' || Array.isArray(row)) { throw invalid(); }
        const field = (name: string) => {
            const keys = aliases(name);
            const values = Object.entries(row).filter(([key]) => keys.has(lower(key))).map(([, value]) => value);
            if (!values.length) { return ''; }
            if (values.length !== 1) { throw invalid(); }
            const value = values[0];
            if (name === 'PortTestClient' && typeof value === 'number') { return String(value); }
            if (typeof value !== 'string') { throw invalid(); }
            return value;
        };
        const name = field('Name');
        const synonym = field('Synonym');
        for (const id of new Set([name, synonym].map(lower).filter(Boolean))) {
            if (service(id) || identities.has(id)) { throw invalid(); }
            identities.add(id);
        }
        const computerName = field('ComputerName') || 'localhost';
        const port = field('PortTestClient');
        if (!localHosts.has(lower(computerName)) || !/^\d+$/u.test(port)) { throw invalid(); }
        const client = { id: String(index), name, synonym, computerName, port: Number(port), infobase: target,
            clientType: field('ClientType') || 'Thin', ...parseVanessaClientLaunchSettings(field('PathToInfobase'), field('AddItionalParameters')) };
        prepareVanessaClientProfile(client, true);
        return client;
    });
    validateVanessaDebugClientSelection({ mode: 'clients', clients: clients.map(client => ({ ...client, computerName: computerIdentity(client.computerName) })) });
    return { clients, parameters: JSON.stringify(json) };
}

type ClientControl = Pick<VanessaRuntimeClients, 'list' | 'apply' | 'close'>;
const lookup = (profiles: readonly VanessaClientProfile[], name: string) => profiles.find(row => lower(row.name) === lower(name));
const sameDatabase = (left: string, right: string) => !!left && normalizeInfobaseConnectionIdentity(left) === normalizeInfobaseConnectionIdentity(right);

/** Saved profiles may share ports until their clients are connected. */
export function assertRunClientPortsAvailable(clients: readonly VanessaDebugClient[], profiles: readonly VanessaClientProfile[]) {
    for (const client of clients) {
        const conflict = profiles.find(profile => profile.connected && lower(profile.name) !== lower(client.name) &&
            profile.port === client.port && computerIdentity(profile.computerName) === computerIdentity(client.computerName));
        if (conflict) { throw new VanessaRunClientPortConflictError(client.name, client.port, conflict.name); }
    }
}

/** Only named profiles from this build may be edited. A reset also requires closing other clients on the target. */
export function planRunClients(clients: readonly VanessaDebugClient[], profiles: readonly VanessaClientProfile[], changesDatabase: boolean) {
    const target = clients[0].infobase;
    const edits: Array<{ client: VanessaDebugClient; expected: VanessaClientProfile | null }> = [];
    const close = new Set<VanessaClientProfile>();
    for (const row of profiles) {
        if (changesDatabase && sameDatabase(row.connection, target)) {
            if (service(row.name)) { throw invalid(); }
            if (row.connected) { close.add(row); }
        }
    }
    assertRunClientPortsAvailable(clients, profiles);
    for (const client of clients) {
        const row = lookup(profiles, client.name);
        const names = [client.name, client.synonym].filter(Boolean).map(lower);
        if (profiles.some(other => other !== row && [other.name, other.synonym].some(id => id && names.includes(lower(id))))) { throw invalid(); }
        if (row) {
            const previous = parseVanessaClientLaunchSettings(row.connection, row.additionalParameters);
            const masked = isMaskedVanessaPassword(previous.password);
            if (masked && !client.password && (previous.username !== client.username || !sameDatabase(row.connection, target))) { throw invalid(); }
            if (matchesVanessaClientSettings(client, row, true) && !(masked && client.password)) { continue; }
            if (row.connected) { close.add(row); }
        }
        edits.push({ client, expected: row ?? null });
    }
    return { edits, close: [...close] };
}

export async function closeRunClients(control: ClientControl, clients: readonly VanessaDebugClient[],
    approved: ReturnType<typeof planRunClients>, changesDatabase: boolean) {
    const current = planRunClients(clients, await control.list(), changesDatabase);
    if (current.close.length !== approved.close.length || current.close.some(row => !approved.close.some(before =>
        sameVanessaClientProfile(row, before) && row.pid === before.pid && row.windowHandle === before.windowHandle)) ||
        current.edits.length !== approved.edits.length || current.edits.some(({ expected, client }, i) => {
            const before = approved.edits[i];
            return client.name !== before.client.name || (expected && before.expected
                ? !sameVanessaClientProfile(expected, before.expected) : expected !== before.expected);
        })) { throw invalid(); }
    for (const row of approved.close) { await control.close(row.name, row); }
    if (planRunClients(clients, await control.list(), changesDatabase).close.length) { throw invalid(); }
}

export async function applyRunClients(control: ClientControl, plan: ReturnType<typeof planRunClients>) {
    for (const { client, expected } of plan.edits) { await control.apply(client, false, expected); }
}

export function verifyRunClients(clients: readonly VanessaDebugClient[], profiles: readonly VanessaClientProfile[]): boolean {
    return clients.every(client => {
        const actual = lookup(profiles, client.name);
        return actual && matchesVanessaClientSettings(client, actual, true);
    });
}
