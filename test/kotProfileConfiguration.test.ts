import assert from 'node:assert/strict';
import test from 'node:test';
import { configureKotProfileSettings, kotWorkspace, normalizeKotProfileValues, publishKotProfileSettings } from '../src/kotProfileConfiguration';
import { SettingsDraftSession, type ConfigurationLayers } from '../src/kotSettingsSession';

test('the whole workspace reads one active profile and preserves native defaults', async () => {
    const defaults: Record<string, unknown> = { 'runVanessa.vanessaEpfPath': 'common/vanessa.epf', 'editor.autoOpenTestProperties': true };
    const nativeWrites: unknown[] = [];
    const profileWrites: unknown[] = [];
    const native = {
        isTrusted: true, workspaceFolders: [{}],
        getConfiguration: (section: string) => ({
            get: (key: string, fallback: unknown) => defaults[(section === 'kotTestToolkit' ? '' : section.slice(15) + '.') + key] ?? fallback,
            inspect: () => undefined,
            update: (...args: unknown[]) => { nativeWrites.push(args); return Promise.resolve(); }
        }),
        onDidChangeConfiguration: () => ({ dispose() {} })
    } as unknown as Parameters<typeof kotWorkspace>[0];
    configureKotProfileSettings(['kotTestToolkit.runVanessa.vanessaEpfPath', 'kotTestToolkit.editor.autoOpenTestProperties'],
        async (...args) => { profileWrites.push(args); });
    const config = kotWorkspace(native);
    const seen: boolean[] = [];
    const watch = config.onDidChangeConfiguration(event => { seen.push(event.affectsConfiguration('kotTestToolkit.editor')); });
    const values = normalizeKotProfileValues({ 'runVanessa.vanessaEpfPath': 'va52/vanessa.epf', 'editor.autoOpenTestProperties': false, token: 'ignore' });
    assert.equal(Object.hasOwn(values, 'token'), false);
    publishKotProfileSettings('va52', values);
    assert.equal(config.getConfiguration('kotTestToolkit.editor').get('autoOpenTestProperties'), false);
    const vanessa = config.getConfiguration('kotTestToolkit');
    assert.equal(vanessa.get('runVanessa.vanessaEpfPath'), 'va52/vanessa.epf');
    await vanessa.update('runVanessa.vanessaEpfPath', 'new.epf', 2);
    await vanessa.update('runVanessa.vanessaEpfPath', 'common.epf', 1);
    assert.deepEqual(profileWrites, [['va52', 'runVanessa.vanessaEpfPath', 'new.epf']]);
    assert.equal(nativeWrites.length, 1);
    publishKotProfileSettings('shared', {});
    assert.equal(config.getConfiguration('kotTestToolkit').get('runVanessa.vanessaEpfPath'), 'common/vanessa.epf');
    assert.deepEqual(seen, [true, true]);
    watch.dispose();
});

test('profile drafts bind to the selected profile without invalidating native settings drafts', async () => {
    const layers: ConfigurationLayers = { defaultValue: true, profileId: 'first', profileValue: false };
    const key = 'kotTestToolkit.editor.example';
    const session = new SettingsDraftSession([{ key, type: 'boolean' }], {
        inspect: () => ({ ...layers }),
        update: async (_key, value, scope) => { if (scope === 'profile') { layers.profileValue = value; } else { layers.workspaceValue = value; } }
    });
    const native = session.snapshot('folder', 'workspace')[0];
    const current = session.snapshot('folder', 'profile')[0];
    assert.equal(current.source, 'profile');
    assert.equal(current.value, false);
    assert.equal(current.inheritedValue, true);
    layers.profileId = 'second';
    await assert.rejects(session.apply([{ key, scope: 'profile', folder: 'folder', token: current.token, reset: true }]), /changed/u);
    await session.apply([{ key, scope: 'workspace', folder: 'folder', token: native.token, value: false }]);
    const updated = session.snapshot('folder', 'profile')[0];
    await session.apply([{ key, scope: 'profile', folder: 'folder', token: updated.token, reset: true }]);
    assert.equal(session.snapshot('folder', 'profile')[0].source, 'workspace');
});
