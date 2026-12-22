import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const nls = JSON.parse(fs.readFileSync('package.nls.json', 'utf8'));
test('KOT keeps frequent execution actions visible and groups recording, inspection and run tracking by task', () => {
    const menus = manifest.contributes.menus; const root = menus['kotTestToolkit.editorContext'];
    const command = (suffix: string) => `kotTestToolkit.editorMenu.${suffix}`;
    for (const suffix of ['vanessaControl.oneStep', 'vanessaControl.runFromLine', 'vanessaControl.runSelection']) {
        assert.ok(root.some((row: any) => row.command === command(suffix)), suffix);
    }
    for (const category of ['execution', 'authoring', 'tracking']) {
        const id = `kotTestToolkit.editorContext.${category}`;
        assert.ok(root.some((row: any) => row.submenu === id));
        assert.ok(manifest.contributes.submenus.some((row: any) => row.id === id));
        assert.ok(menus[id].length > 1);
    }
    assert.ok(!root.some((row: any) => row.command === command('vanessaControl.formChecks')));
    assert.ok(!root.some((row: any) => row.command === command('switchTrackedScenarioRunForFeature')));
    const all = Object.entries(menus).filter(([name]) => name.startsWith('kotTestToolkit.editorContext')).flatMap(([, rows]) => rows as any[]);
    const ids = all.filter(row => row.command).map(row => row.command);
    assert.equal(new Set(ids).size, ids.length, 'each editor action has one location');
});

test('connection preferences are out of the Test Manager view title and automatic startup remains disabled by default', () => {
    assert.ok(!manifest.contributes.menus['view/title'].some((row: any) =>
        row.command === 'kotTestToolkit.vanessaControl.connectionSettings' && row.when === 'view == kotTestToolkit.phaseSwitcherView'));
    const properties = Object.assign({}, ...manifest.contributes.configuration.map((section: any) => section.properties));
    assert.equal(properties['kotTestToolkit.vanessaControl.autoStart'].default, false);
    assert.equal(properties['kotTestToolkit.vanessaControl.formCompletions'].default, true);
});
test('the editor offers the settings action for compiled SPPR features and separates context restore from run actions', () => {
    const alias = 'kotTestToolkit.editorMenu.vanessaControl.applyCompiledSettings';
    const entry = manifest.contributes.menus['kotTestToolkit.editorContext.execution'].find((row: any) => row.command === alias);
    assert.equal(entry.when, 'kotTestToolkit.compiledSpprFeature && resourceExtname == .feature && resourceScheme == file');
    const restore = manifest.contributes.menus['kotTestToolkit.editorContext'].find((row: any) => row.command === 'kotTestToolkit.editorMenu.vanessaControl.restoreContext');
    assert.equal(restore.group, '01b_context@0');
});
test('MXL comparison opens from the editor file menu and the Test Manager dropdown', () => {
    const command = 'kotTestToolkit.editorMenu.compareMxlWithFile';
    assert.ok(manifest.contributes.menus['kotTestToolkit.editorContext.workWithFiles'].some((entry: any) => entry.command === command));
    assert.equal(manifest.contributes.menus['kotTestToolkit.phaseSwitcher.maintenance'][0].command, command);
    assert.equal(nls['menu.compareMxlWithFile.title'], 'Compare MXL…');
});
test('editor context has a single KOT submenu with concise command aliases', () => {
    const menus = manifest.contributes.menus;
    const submenus = menus['editor/context'].filter((entry: any) => entry.submenu);
    assert.deepEqual(submenus.map((entry: any) => entry.submenu), ['kotTestToolkit.editorContext']);
    assert.equal(submenus[0].group, 'navigation@99', 'KOT appears immediately before the built-in Peek submenu (order 100)');
    const entries = Object.entries(menus).filter(([key]) => key === 'editor/context' || key.startsWith('kotTestToolkit.editorContext'))
        .flatMap(([, value]) => value as any[]);
    const ids = entries.filter(entry => entry.command).map(entry => entry.command);
    assert.ok(ids.includes('kotTestToolkit.editorMenu.openScenarioEditor'));
    assert.ok(!ids.includes('kotTestToolkit.editorMenu.openSubscenario'), 'F12 replaces the redundant YAML navigation item');
    for (const id of ids) {
        const command = manifest.contributes.commands.find((item: any) => item.command === id);
        assert.ok(command, id);
        assert.ok(!String(nls[command.title.slice(1, -1)] ?? command.title).startsWith('KOT -'), id);
        assert.ok(menus.commandPalette.some((item: any) => item.command === id && item.when === 'false'));
    }
});

test('translation is available in the KOT submenu for the current line or selection in writable tests', () => {
    const menus = manifest.contributes.menus;
    const command = 'kotTestToolkit.editorMenu.translateScenarioSteps';
    const entry = menus['kotTestToolkit.editorContext'].find((row: any) => row.command === command);
    assert.ok(entry);
    assert.equal(entry.group, '03_files@0');
    assert.ok(!menus['editor/context'].some((row: any) => row.command === command));
    assert.ok(!menus['kotTestToolkit.editorContext.editing'].some((row: any) => row.command === command));
    for (const extension of ['.feature', '.yaml', '.yml', '.md']) {
        const when = entry.when.replace(/resourceExtname\s*==\s*(\.[a-z]+)/giu,
            (_: string, value: string) => String(value === extension));
        for (const editorHasSelection of [false, true]) {
            const context = { editorTextFocus: true, editorReadonly: false, editorHasSelection };
            assert.equal(vm.runInNewContext(when, context), extension !== '.md');
            assert.equal(vm.runInNewContext(when, { ...context, editorReadonly: true }), false);
        }
    }
});

test('the editor keeps its create picker and the temporary scenario button belongs only to Test Manager', () => {
    const menus = manifest.contributes.menus;
    assert.ok(menus['kotTestToolkit.editorContext'].some((entry: any) => entry.command === 'kotTestToolkit.editorMenu.showCreateScenarioMenu'));
    assert.equal(menus['kotTestToolkit.editorContext.create'], undefined);
    const command = 'kotTestToolkit.newTemporaryScenario';
    assert.ok(!menus['editor/title'].some((entry: any) => entry.command === command));
    assert.deepEqual(menus['view/title'].filter((entry: any) => entry.command === command), [
        { command, when: 'view == kotTestToolkit.phaseSwitcherView', group: 'navigation@2' }
    ]);
    assert.equal(manifest.contributes.commands.find((entry: any) => entry.command === command).icon, '$(gist)');
});

test('editor aliases use the shared dispatcher and point to contributed commands', () => {
    const commands = new Set(manifest.contributes.commands.map((item: { command: string }) => item.command));
    const registrations = fs.readdirSync('src').filter(file => file.endsWith('.ts'))
        .flatMap(file => [...fs.readFileSync(`src/${file}`, 'utf8').matchAll(/registerCommand\(['"]([^'"]+)['"]/gu)].map(match => match[1]));
    for (const id of commands) {
        if (typeof id !== 'string' || !id.startsWith('kotTestToolkit.editorMenu.')) { continue; }
        assert.ok(!registrations.includes(id), `${id} must not be registered twice during activation`);
        assert.ok(commands.has(id.replace('kotTestToolkit.editorMenu.', 'kotTestToolkit.')), `${id} needs a real dispatch target`);
    }
});

test('Vanessa F11 applies to ready feature and YAML steps, preserving other files and active debuggers', () => {
    const keybinding = manifest.contributes.keybindings.find((item: any) => item.command === 'kotTestToolkit.vanessaControl.oneStep');
    assert.equal(keybinding.key, 'f11');
    for (const ext of ['.feature', '.yaml', '.md', '.json']) {
        for (const ready of [false, true]) {
            for (const focused of [false, true]) {
                for (const debugging of [false, true]) {
                    const when = keybinding.when.replace(/resourceExtname\s*==\s*(\.[a-z]+)/giu,
                        (_: string, value: string) => String(value === ext));
                    const active = vm.runInNewContext(when, { editorTextFocus: focused, inDebugMode: debugging,
                        kotTestToolkit: { vanessaControlCanStep: ready } });
                    assert.equal(active, ['.feature', '.yaml'].includes(ext) && ready && focused && !debugging, `${ext},${ready},${focused},${debugging}`);
                }
            }
        }
    }
});

test('runtime variables have their own always available tab in the secondary sidebar', () => {
    const container = 'kotTestToolkitVanessaVariablesContainer';
    assert.ok(manifest.contributes.viewsContainers.secondarySidebar.some((item: any) => item.id === container));
    const [properties] = manifest.contributes.views.kotTestToolkitPropertiesContainer;
    assert.equal(properties.id, 'kotTestToolkit.scenarioProperties');
    assert.equal(properties.when, undefined, 'hiding Properties must not remove a sidebar tab');
    const [view] = manifest.contributes.views[container];
    assert.equal(view.id, 'kotTestToolkit.vanessaVariables');
    assert.equal(view.when, undefined);
    assert.notEqual(view.visibility, 'collapsed');
});
