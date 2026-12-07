import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { parseVanessaRecordingStatus, VanessaRuntimeAuthoring } from '../src/vanessaControlAuthoring';
import { parseVanessaClientLaunchSettings, VanessaRuntimeClients } from '../src/vanessaControlClients';
import { VanessaRuntimeDiagnostics } from '../src/vanessaControlDiagnostics';
import { VanessaFormStepCache } from '../src/vanessaControlFormSteps';
import { getVanessaFormTools } from '../src/vanessaControlFormTools';
import { parseVanessaFormTree, VanessaFormControlError, VanessaRuntimeForms, vanessaFormReplyText } from '../src/vanessaControlForms';
import { assessVanessaControlCapabilities, parseVanessaControlReply, readVanessaStructuredReply } from '../src/vanessaControlProtocol';
import { mapVanessaStepResults } from '../src/vanessaControlStepResults';
import { parseVanessaVariables } from '../src/vanessaControlVariables';

const fixture = (name: string) => JSON.parse(fs.readFileSync(`test/fixtures/vanessa-control/1.2.043.52/${name}.live.json`, 'utf8'));

test('VA .52 reads a profile by synonym, reports a masked password, and verifies profile deletion', async () => {
    const replies = fixture('profiles');
    let deleted = false;
    const runtime = new VanessaRuntimeClients({ request: async (operation, fields) => {
        if (operation === 'get') {
            assert.ok(fields?.name === 'KOTAlias' || fields?.name === 'KOT Probe');
            return fields?.name === 'KOTAlias' ? replies.get : replies.masked;
        }
        if (operation === 'list') { return deleted ? replies.last : replies.list; }
        assert.equal(operation, 'delete');
        assert.deepEqual(fields, { name: 'KOT Probe', confirm: true });
        deleted = true;
        return replies.delete;
    } });
    const profile = await runtime.get('KOTAlias');
    assert.equal(profile.name, 'KOT Probe');
    assert.equal(profile.synonym, 'KOTAlias');
    const masked = await runtime.get(profile.name);
    assert.equal(parseVanessaClientLaunchSettings(masked.connection, masked.additionalParameters).password, '*****');
    await assert.rejects(runtime.delete(masked), /changed/u);
    await runtime.delete(profile);
    assert.ok(deleted);
    await assert.rejects(runtime.delete((await runtime.list())[0]), /disconnected, non-service/u);
});

test('VA .52 live schemas preserve KOT capabilities and report missing tools individually', () => {
    const { tools } = fixture('tools') as { tools: Array<{ name: string; inputSchema: unknown }> };
    const full = assessVanessaControlCapabilities(tools);
    assert.deepEqual(Object.entries(full).filter(([, value]) => !value.supported).map(([name]) => name), ['mxlOpen']);
    assert.deepEqual(full.mxlOpen, { supported: false, reason: 'missingTool' });

    const enabled = new Set<string>(fixture('tool-names.limited'));
    assert.equal(tools.length - enabled.size, 3);
    const limitedTools = tools.filter(tool => enabled.has(tool.name));
    const limited = assessVanessaControlCapabilities(limitedTools);
    assert.deepEqual(Object.entries(limited).filter(([, value]) => !value.supported).map(([name]) => name).sort(),
        ['formChecks', 'formSuggestions', 'formTree', 'mxlOpen', 'results', 'resultsJson', 'screenshotWindows']);
    assert.ok(!getVanessaFormTools(limitedTools).some(tool => tool.name === 'get_form_analysis'));
});

for (const language of ['en', 'ru'] as const) {
    test(`VA .52 live ${language} responses confirm idle state, empty context and tool errors`, () => {
        const replies = fixture(`idle.${language}`);
        const state = replies.get_vanessa_automation_state;
        assert.deepEqual(parseVanessaControlReply('get_vanessa_automation_state', state), { kind: 'state', state: 'idle' });
        assert.equal(readVanessaStructuredReply(state)?.vaVersion, 'ver 1.2.043.52');
        assert.deepEqual(parseVanessaRecordingStatus(vanessaFormReplyText(replies.user_actions_recording)), { recording: false, complete: false, captureId: undefined });
        assert.deepEqual(parseVanessaVariables(replies.manage_variables), []);
        assert.throws(() => vanessaFormReplyText(replies.get_form_analysis), (error: unknown) => error instanceof VanessaFormControlError &&
            error.details === (language === 'en' ? 'Testclient is not connected.' : 'Клиент тестирования не подключен.'));
        assert.equal(readVanessaStructuredReply(replies.get_test_results)?.reason, 'no_results');
        assert.deepEqual(parseVanessaControlReply('run_scenario', replies.run_missing), { kind: 'toolError' });
    });

    test(`VA .52 live ${language} window lists and screenshot confirmation retain the selected window`, async () => {
        const replies = fixture(`client.${language}`);
        const identity = { client: 'fixture', windowTitle: 'Configuration', formName: '' };
        const forms = new VanessaRuntimeForms({ identity: async () => identity, request: async () => replies.windows_connected });
        assert.deepEqual((await forms.windows()).titles, ['Configuration']);
        assert.deepEqual(parseVanessaFormTree(replies.form_elements_connected, identity, '').elements, []);

        const profiles = fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/clients-connected.live.ru.md', 'utf8');
        const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
        const file = 'C:\\KOT\\capture.png';
        const diagnostics = new VanessaRuntimeDiagnostics({
            isCurrent: () => true, supported: () => true,
            screenshotFile: async capture => await capture(file) ?? png,
            request: async (tool, args) => {
                if (tool === 'manage_test_client_profiles') { return { content: [{ type: 'text', text: profiles }] }; }
                if (tool === 'get_window_list_os') { return replies.os_windows_connected; }
                assert.equal(args.file_name, file);
                return replies.os_screenshot_connected;
            }
        });
        const windows = await diagnostics.windows();
        assert.deepEqual(windows.titles, ['Configuration']);
        assert.deepEqual(await diagnostics.screenshot(windows, 'Configuration'), png);
    });
}

test('VA .52 live English form tree records effective visibility and provides Gherkin', async () => {
    const replies = fixture('form.en');
    const identity = { client: 'fixture', windowTitle: 'KOTMcpPermissions', formName: 'ExternalDataProcessor.KOTMcpPermissions.Form.Settings' };
    const tree = parseVanessaFormTree(replies.form_elements_connected, identity, '');
    const field = tree.elements.find(element => element.name === 'FixtureText');
    assert.equal(field?.kind, 'field');
    assert.equal(field?.visible, undefined);

    const authoring = new VanessaRuntimeAuthoring({ generation: 1, supportsRecordingResult: true, isCurrent: () => true,
        client: async () => identity.client, formIdentity: async () => identity.formName,
        request: async (_tool, args) => args.format === 'gherkin' ? replies.form_checks_connected : replies.form_suggestions_connected });
    assert.match(await authoring.formSteps('checks'), /Then the form attribute named "FixtureText" became equal to "Example"/u);
    assert.match(await authoring.formSteps('suggestions'), /Then "FixtureText" form attribute became equal to "Example"/u);
});

test('VA .52 live form details restore visible English client elements and keep descendants of a hidden group hidden', async () => {
    const replies = fixture('form-details');
    const identity = { client: 'KOTStage5Client', windowTitle: 'KOTMcpPermissions', formName: 'ExternalDataProcessor.KOTMcpPermissions.Form.Settings' };
    const runtime = new VanessaRuntimeForms({ supportsActiveElement: true, supportsFormMenus: true, treeIncludesEffectiveVisibility: true,
        supportsElementSteps: true, identity: async () => identity, request: async (tool, args) => {
            if (tool === 'get_form_analysis') {
                assert.deepEqual(args, { format: 'elements', compact: false, only_visible: false, include_menus: true });
                return replies.elements;
            }
            if (tool === 'get_active_form_element') { return replies.active; }
            if (tool === 'get_form_element_steps') { assert.equal(args.element_name, 'FixtureText'); return replies.suggestions; }
            return args.element_name === 'HiddenText' ? replies.hidden : replies.element;
        } });
    const tree = await runtime.read();
    assert.equal(tree.form.activeElementPath, 'Form.FixtureText');
    assert.equal(tree.elements.find(element => element.name === 'FixtureText')?.visible, undefined);
    assert.equal(tree.elements.find(element => element.name === 'HiddenGroup')?.children[0].visible, false);
    assert.equal(tree.elements.find(element => element.name === 'FixtureLink')?.kind, 'decoration');
    const steps = await runtime.steps(tree, 'Form.FixtureText', new VanessaFormStepCache(), 'ru');
    assert.match(steps.text, /FixtureText/u);
    const field = steps.snapshot.elements.find(element => element.name === 'FixtureText');
    assert.equal(field?.visible, true);
    assert.equal(field?.valuePreview, 'Example');
    await assert.rejects(runtime.steps(tree, 'Form.HiddenGroup.HiddenText', new VanessaFormStepCache(), 'ru'));
    const authoring = new VanessaRuntimeAuthoring({ generation: 1, isCurrent: () => true,
        client: async () => identity.client, formIdentity: async () => identity.formName, request: async () => replies.checks });
    assert.match(await authoring.elementSteps('checks', 'FixtureText'), /FixtureText.*Example/u);
});

test('VA .52 live button search separates names from titles and does not act on ambiguous titles', () => {
    const replies = fixture('form-details');
    assert.match(vanessaFormReplyText(replies.findName), /\[FixtureText\]/u);
    assert.match(vanessaFormReplyText(replies.findTitle), /\[FormHelp\]/u);
    assert.match(vanessaFormReplyText(replies.findVisible), /с учетом родителей: да/u);
    assert.match(vanessaFormReplyText(replies.findDuplicate), /Найдено элементов: 2/u);
    assert.match(vanessaFormReplyText(replies.buttonName), /FixtureRight/u);
    assert.equal(replies.buttonTitle.isError, true);
    assert.match(replies.buttonTitle.content[0].text, /Не получилось однозначно/u);
    assert.deepEqual(replies.afterTitle, replies.afterName);
    assert.match(vanessaFormReplyText(replies.actions), /Все действия выполнены успешно/u);
    assert.match(vanessaFormReplyText(replies.afterActions), /Значение: Prepared/u);
});

test('VA .52 standalone decoration uses the exact element name and rechecks the form before clicking', async () => {
    const replies = fixture('form-details');
    const identity = { client: 'KOTStage5Client', windowTitle: 'KOTMcpPermissions', formName: 'ExternalDataProcessor.KOTMcpPermissions.Form.Settings' };
    let switched = false; let clicks = 0;
    const runtime = new VanessaRuntimeForms({ identity: async () => switched ? { ...identity, windowTitle: 'Another form' } : identity,
        request: async (tool, args) => {
            if (tool === 'get_form_analysis') { return replies.elements; }
            if (tool === 'get_form_element_data') { assert.equal(args.element_name, 'FixtureLink'); return replies.hyperlinkDetails; }
            assert.equal(tool, 'manage_form_elements');
            assert.deepEqual(args, { action: 'click_hyperlink', element_name: 'FixtureLink' });
            clicks++;
            return replies.hyperlink;
        } });
    const snapshot = await runtime.read();
    await runtime.clickHyperlink(snapshot, 'Form.FixtureLink');
    assert.match(vanessaFormReplyText(replies.afterLink), /Значение: Link/u);
    switched = true;
    await assert.rejects(runtime.clickHyperlink(snapshot, 'Form.FixtureLink'));
    assert.equal(clicks, 1);
});

test('VA .52 live English run summary and both result formats confirm the executed step', () => {
    const replies = fixture('run.en');
    assert.deepEqual(parseVanessaControlReply('run_scenario', replies.run_feature), { kind: 'runResult', status: 'passed', scenarioCount: 1 });
    const source = '# language: en\nFeature: KOT fixture\nScenario: KOT wait\n    And Delay 1\n';
    for (const result of [replies.results_md, replies.results_json]) {
        assert.deepEqual(parseVanessaControlReply('get_test_results', result), { kind: 'runtimeResult', status: 'passed' });
        assert.deepEqual(mapVanessaStepResults(result, source, 1, undefined, undefined, 'C:\\KOT\\probe.feature'), [{ lineNumber: 4, status: 'passed' }]);
    }
});

test('VA .52 live replies distinguish group execution, example runs, and a failed scenario before a passing last scenario', () => {
    const replies = fixture('run-lines');
    const file = 'C:\\KOT\\steps.feature';
    assert.deepEqual(parseVanessaControlReply('execute_feature_step', replies.step4), {
        kind: 'detailedStepResult', requestedLine: 4, executedLine: 5, featurePath: file
    });
    assert.deepEqual(parseVanessaControlReply('execute_feature_step', replies.step7), {
        kind: 'detailedStepResult', requestedLine: 7, executedLine: 7, featurePath: file
    });
    for (const rejected of [replies.step8, replies.step14]) {
        assert.deepEqual(parseVanessaControlReply('execute_feature_step', rejected), { kind: 'toolError' });
    }
    assert.deepEqual(parseVanessaControlReply('run_scenario', replies.selectedExample), { kind: 'runResult', status: 'passed', scenarioCount: 1 });
    assert.deepEqual(parseVanessaControlReply('run_scenario', replies.first), {
        kind: 'runFailure', lineNumber: 6, message: 'Не получилось вычислить выражение: 1'
    });
    assert.match(vanessaFormReplyText(replies.sameKey), /Имя сценария: Same/u);
});
