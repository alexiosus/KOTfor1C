import assert from 'node:assert/strict';
import test from 'node:test';
import { closeRunClients, planRunClients, readRunClients, VanessaRunClientPortConflictError, verifyRunClients } from '../src/vanessaRunClients';
import { type VanessaClientProfile } from '../src/vanessaControlClients';

const client = { Name: 'Demo', Synonym: 'Sales', ComputerName: 'localhost', ClientType: 'Thin', PortTestClient: 49000,
    PathToInfobase: 'File="C:/Old";', AdditionalParameters: '/N"Demo" /P"" /Len' };
const target = 'C:/New';
const row: VanessaClientProfile = { name: 'Demo', synonym: 'Sales', computerName: 'localhost', clientType: 'Тонкий',
    port: 49000, connection: 'File="C:/New";', additionalParameters: '/N"Demo" /P"" /Len', connected: true, pid: 23, windowHandle: '92' };
const input = (rows: unknown[]) => JSON.stringify({ TestClient: { datatestclients: rows }, GlobalVars: { PathToInfobase: 'business value' } });

test('nested client lists stay separate from settings and business variables, and every target must match', () => {
    const second = { ...client, Name: 'Admin', Synonym: '', PortTestClient: '49001' };
    const { clients, parameters } = readRunClients(input([client, second]), target);
    assert.equal(clients.length, 2);
    assert.equal(clients[0].additionalParameters, '/Len');
    assert.equal(clients[1].port, 49001);
    assert.equal(clients[1].infobase, target);
    assert.equal(JSON.parse(parameters).GlobalVars.PathToInfobase, 'business value');
    assert.doesNotMatch(parameters, /Demo|datatestclients/u);
    const other = { ...row, name: 'Admin', synonym: '', port: 49001 };
    assert.equal(verifyRunClients(clients, [other, row]), true);
    assert.equal(verifyRunClients(clients, [row]), false);
    assert.equal(verifyRunClients(clients, [row, { ...other, port: 49004 }]), false);
    assert.equal(verifyRunClients(clients, [row, { ...other, connection: 'File="C:/Old";' }]), false);
});

test('only affected clients close and an unchanged connected profile is reused when possible', async () => {
    const { clients } = readRunClients(input([client]), target);
    const rows = [row, { ...row, name: 'Other', synonym: '', port: 49002 },
        { ...row, name: 'Independent', synonym: '', port: 49003, connection: 'File="C:/Independent";' }];
    assert.deepEqual(planRunClients(clients, rows, false), { edits: [], close: [] });
    const plan = planRunClients(clients, rows, true);
    assert.deepEqual(plan.close.map(item => item.name), ['Demo', 'Other']);
    const closed: string[] = [];
    const control = { list: async () => rows.map(item => ({ ...item, connected: !closed.includes(item.name) })),
        close: async (name: string) => { closed.push(name); }, apply: async () => assert.fail() };
    await closeRunClients(control, clients, plan, true);
    assert.deepEqual(closed, ['Demo', 'Other']);
});

test('a disconnected saved profile with the requested port does not block adding or updating a run client', () => {
    const { clients } = readRunClients(input([client]), target);
    const existing = { ...row, connected: false, port: 1538 };
    const previous = { ...row, name: 'KOT-Previous-Demo', synonym: '', connected: false };
    for (const changesDatabase of [false, true]) {
        assert.deepEqual(planRunClients(clients, [existing, previous], changesDatabase), {
            edits: [{ client: clients[0], expected: existing }], close: []
        });
        assert.deepEqual(planRunClients(clients, [previous], changesDatabase), {
            edits: [{ client: clients[0], expected: null }], close: []
        });
    }
});

test('a connected profile on the same computer reports the port and both client names', () => {
    const { clients } = readRunClients(input([client]), target);
    const conflict = { ...row, name: 'Other', synonym: '' };
    for (const computerName of ['LOCALHOST', '127.0.0.1', '::1']) {
        assert.throws(() => planRunClients(clients, [row, { ...conflict, computerName }], false), {
            clientName: 'Demo', port: 49000, profileName: 'Other'
        });
    }
    assert.deepEqual(planRunClients(clients, [row, { ...conflict, computerName: 'another-pc' }], false), { edits: [], close: [] });
});

test('a saved profile that connects after approval blocks preparation before clients are closed', async () => {
    const { clients } = readRunClients(input([client]), target);
    const previous = { ...row, name: 'Other', synonym: '', connected: false };
    const plan = planRunClients(clients, [row, previous], true);
    const control = { list: async () => [row, { ...previous, connected: true }],
        close: async () => assert.fail(), apply: async () => assert.fail() };
    await assert.rejects(closeRunClients(control, clients, plan, true), VanessaRunClientPortConflictError);
});

test('ambiguous clients, service profiles and masked credentials cannot be repointed', () => {
    for (const rows of [[], [client, client], [{ ...client, Name: 'Этот клиент' }], [{ ...client, ComputerName: 'other' }],
        ...['localhost', '127.0.0.1', '::1'].map(ComputerName => [client, { ...client, Name: 'Other', Synonym: '', ComputerName }]),
        [{ ...client, PortTestClient: 0 }], [{ ...client, AdditionalParameters: '/P"*****"' }]]) {
        assert.throws(() => readRunClients(input(rows), target));
    }
    const { clients } = readRunClients(input([client]), target);
    assert.throws(() => planRunClients(clients, [{ ...row, name: 'Conflict', synonym: '' }], false), VanessaRunClientPortConflictError);
    assert.throws(() => planRunClients(clients, [{ ...row, name: 'Other', synonym: 'Demo', port: 49009, connected: false }], false));
    assert.throws(() => planRunClients(clients, [{ ...row, connection: 'File="C:/Old";', additionalParameters: '/N"Demo" /P"*****"' }], false));
    assert.throws(() => planRunClients(clients, [{ ...row, name: 'This client', synonym: '', port: 0 }], true));
});
