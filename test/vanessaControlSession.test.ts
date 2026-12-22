import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { VanessaControlSession } from '../src/vanessaControlSession';
import { VanessaControlBusyError, withVanessaCommand } from '../src/vanessaControlLease';
import { VanessaAuthoringError } from '../src/vanessaControlAuthoring';
import type { VanessaControlTransport } from '../src/vanessaControlTransport';
import { createProjectDefinitionView } from '../src/projectDefinition';
import { parseExportScenarios } from '../src/exportScenarioParser';
import { prepareVanessaResultSources } from '../src/vanessaControlStepSources';
import { isVanessaRunFeatureCopy } from '../src/vanessaRunFeatureCopy';
import { applyVanessaContextRestore, planVanessaContextRestore } from '../src/vanessaControlContextRestore';

const tools = JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/tools.json', 'utf8')).tools;

for (const version of ['1.2.043.45', '1.2.043.47']) {
    test(`MXL opening through ${version} uses a text step without loading another feature and requires its own result`, async t => {
        const path = await import('node:path'); const os = await import('node:os');
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-mxl-session-')); t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
        const resultPath = path.join(directory, 'result.json'); let acknowledge = false;
        const wire = fake(async (name, args) => {
            if (name === 'execute_step_from_text') {
                assert.ok(String(args.stepText).startsWith('И я выполняю код встроенного языка\n'));
                if (acknowledge) { fs.writeFileSync(resultPath, '{"opened":true}'); }
                return { content: [{ type: 'text', text: 'Шаг выполнен успешно' }] };
            }
            return state();
        });
        wire.listTools = async () => JSON.parse(fs.readFileSync(`test/fixtures/vanessa-control/${version}/tools.json`, 'utf8')).tools;
        const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
        await assert.rejects(session.openMxlFile('C:\\Макет.mxl', resultPath), /confirm/u);
        assert.equal(session.snapshot.status, 'ready'); acknowledge = true;
        await session.openMxlFile('C:\\Макет.mxl', resultPath);
        assert.equal(session.snapshot.status, 'ready'); assert.equal(session.snapshot.execution, undefined);
        assert.ok(!wire.calls.some(name => ['open_feature_file', 'execute_feature_step', 'load_features', 'select_step'].includes(name)));
        await session.detach();
    });
}

test('in-flight requests expose a safe tool label until completion, without request arguments', async () => {
    const session = new VanessaControlSession(); let hold = false; let release!: () => void; let started!: () => void;
    const beginning = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const wire = fake(async () => { if (hold) { started(); await gate; } return state(); });
    await session.attach(wire, 'http://localhost:9876'); hold = true;
    const pending = session.refreshState(); await beginning;
    assert.equal((session.snapshot as any).request?.tool, 'get_vanessa_automation_state');
    assert.equal(session.snapshot.request?.background, true);
    release(); await pending; assert.equal((session.snapshot as any).request, undefined); await session.detach();
});

test('failed MXL capture verifies the active profile and run with multiple connected clients', async () => {
    const profiles = JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.52/profiles.live.json', 'utf8')).list.content[0].text.replaceAll('❌ не подключён', '✅ подключён');
    const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
    let profile = 'KOT Probe'; let runId = 'actual-run';
    const captures: Record<string, unknown>[] = [];
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return text(JSON.stringify({ schemaVersion: '1.1', ok: true, isRunning: false, runId,
            testClientConnected: true, testClientProfile: profile })); }
        if (name === 'manage_test_client_profiles') { return text(profiles); }
        if (name === 'get_active_window_data') { return text(args.type === 'window_caption' ? 'Own window' : 'Own.Form'); }
        if (name === 'get_form_analysis') { return text('# Анализ текущей формы\n\n## Элементы формы\n```text\n- Own window [] {Тестируемое окно клиентского приложения} {Видимость:Да}\n-- Own form [Own.Form] {Тестируемая форма} {Видимость:Да}\n--- Spreadsheet [Spreadsheet] {ТестируемоеПолеФормы} {Видимость:Да}\n```'); }
        if (name === 'get_active_form_element') { return text('# Активный элемент формы\n\n```json\n{"state":"no_focus","window":"Own window","form":{"name":"Own.Form"}}\n```'); }
        if (name === 'save_table_document_to_file') { captures.push({ ...args }); return text('Saved'); }
        return text('');
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.47/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const expected = { profile: 'KOT Probe', runId: 'actual-run' };
    const save = () => session.withFormControl(forms => forms.saveTableDocument('Spreadsheet', 'C:\\temp\\actual.mxl'), undefined, expected);
    await save();
    assert.deepEqual(captures, [{ file_name: 'C:\\temp\\actual.mxl', form_element_name: 'Spreadsheet', format: 'mxl' }]);
    profile = 'Этот клиент'; await assert.rejects(save(), /test client changed/u);
    profile = 'KOT Probe'; runId = 'next-run'; await assert.rejects(save(), /test client changed/u);
    assert.equal(captures.length, 1);
    await session.detach();
});

test('VA .54 confirms an MXL failure after its one-step error while the running flag is briefly still set', async () => {
    const file = 'C:\\Tests\\mxl.feature'; const step = 'Given "SpreadsheetDocument" spreadsheet document is equal to "Reference" by template';
    const json = (value: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: '1.1', ...value }) }] });
    let executed = false; let polls = 0;
    const wire = fake(async name => {
        if (name === 'get_vanessa_automation_state') {
            return json({ ok: true, vaVersion: 'ver 1.2.043.54', runId: executed ? 'new' : 'old', isRunning: executed && ++polls <= 2,
                currentFeature: { fullPath: file }, currentStep: { lineNumber: 4, status: executed ? 'failed' : '' } });
        }
        if (name === 'get_test_results') {
            return executed ? json({ ok: true, isRunning: polls <= 2, isComplete: true, runId: 'new', status: 'failed', featurePath: file,
                failedStep: { lineNumber: 4, name: step }, steps: [{ lineNumber: 4, status: 'failed', name: step }], error: { message: 'MXL mismatch' } }) :
                json({ ok: false, isRunning: false, runId: 'old' });
        }
        if (name === 'execute_feature_step') {
            executed = true; return { isError: true, content: [{ type: 'text', text: 'ACTION_FAILED: [Failed] MXL mismatch' }] };
        }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${file}\n\n## Активный документ\n- Строка: 4` }] }; }
        return { content: [] };
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.52/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', file, 4).catch(error => assert.match(String(error), /MXL mismatch/u));
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.failure?.stepDescription, step);
    assert.equal(wire.calls.filter(name => name === 'execute_feature_step').length, 1);
    assert.ok(polls >= 3);
    await session.detach();
});

test('client list polling is marked as background without hiding the request from session observers', async () => {
    const pending = deferred<{ content: Array<{ type: 'text'; text: string }> }>(); const started = deferred<void>();
    const wire = fake(async name => {
        if (name === 'manage_test_client_profiles') { started.resolve(); return pending.promise; }
        return state();
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const reading = session.withTestClientControl(clients => clients.list()); await started.promise;
    assert.deepEqual(session.snapshot.request, { tool: 'manage_test_client_profiles', count: 1, background: true });
    pending.resolve({ content: [{ type: 'text', text: '# Список профилей клиентов тестирования\n\nПрофили не настроены. Добавьте профиль на вкладке \'Клиенты тестирования\' в настройках VA.' }] });
    assert.deepEqual(await reading, []); assert.equal(session.snapshot.request, undefined); await session.detach();
});

test('recording status polling cannot replace foreground recording progress', async () => {
    const stopped = deferred<ReturnType<typeof state>>(); const stopStarted = deferred<void>();
    const status = deferred<ReturnType<typeof state>>(); const statusStarted = deferred<void>();
    const recordingStatus = { content: [{ type: 'text' as const, text: '# Результат записи действий пользователя\n\n- Запись идёт: Нет\n- Есть завершённый результат: Нет\n' }] };
    let holdStatus = false;
    const wire = fake(async (name, args) => {
        if (name === 'user_actions_recording') {
            if (args.action === 'stop') { stopStarted.resolve(); return stopped.promise; }
            if (holdStatus) { statusStarted.resolve(); return status.promise; }
            return recordingStatus;
        }
        return state();
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.47/tools.json', 'utf8')).tools;
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const stopping = session.runFormTool('user_actions_recording', { action: 'stop' }); await stopStarted.promise;
    holdStatus = true;
    const polling = session.refreshState(); await statusStarted.promise;
    assert.deepEqual(session.snapshot.request, { tool: 'user_actions_recording', count: 2, background: false });
    stopped.resolve(recordingStatus);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(session.snapshot.request, { tool: 'user_actions_recording', count: 1, background: true });
    status.resolve(recordingStatus); await Promise.all([stopping, polling]);
    assert.equal(session.snapshot.status, 'ready'); assert.equal(session.snapshot.request, undefined); await session.detach();
});
const state = (running = false) => ({ content: [{ type: 'text' as const, text: fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/state-running.ru.md', 'utf8').replace('Выполнение сценариев: да', `Выполнение сценариев: ${running ? 'да' : 'нет'}`) }] });
const capturedReply = (name: string) => ({ content: [{ type: 'text' as const, text: fs.readFileSync(`test/fixtures/vanessa-control/1.2.043.45/${name}`, 'utf8') }] });

test('loading a saved feature checks for unsaved tabs before load and finishes on the load acknowledgement', async t => {
    const path = await import('node:path'); const os = await import('node:os');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-load-feature-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const filePath = path.join(directory, 'test.feature');
    const text = 'Feature: Test\nScenario: Trial\n  And Delay 0\n';
    fs.writeFileSync(filePath, text);
    let editorReads = 0;
    const wire = fake(async (name, args) => {
        if (name === 'get_editor_state') {
            assert.equal(++editorReads, 1);
            assert.equal(args.includeContent, false);
            return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 0' }] };
        }
        if (name === 'load_features') {
            assert.deepEqual(args, { path: filePath });
            return { content: [{ type: 'text', text: '# Загрузка фич\n\n- Загружено: да' }] };
        }
        return state();
    });
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    try {
        await session.loadSavedFeature(filePath, text, () => true);
        assert.deepEqual(wire.calls.filter(name => ['get_editor_state', 'open_feature_file', 'load_features'].includes(name)), ['get_editor_state', 'load_features']);
    } finally { await session.detach(); }
});

for (const mode of ['runFromLine', 'runFeature'] as const) {
test(`${mode} reports the actual failed line and message when the remaining rows are Skipped and state is loaded-not-run`, async () => {
    const session = new VanessaControlSession(); let executed = false; let cursor = 26;
    const file = 'C:\\KOT\\failure-skipped.feature';
    const steps = [
        'And I save "Покупатель из feature" in "WorkshopCustomer" variable',
        'And I remember workshop message "Native source is ready"',
        'And In the command interface I select "Sales" "Customers"',
        'Then "Customers" window is opened', 'And I click the button named "Create"',
        'Then "Counterparty (create)" window is opened',
        'And I input "$WorkshopCustomer$" text in the field named "DescriptionFull"',
        'And I move to the next attribute', 'And I click the button named "FormWriteAndClose"',
        'And I wait "Counterparty (create)*" window closing in 10 seconds',
        'Then "Customers" window is opened', 'And I activate field named "Description" in "List" table',
        'And I go to line in "List" table', 'And I go to line in "List" table'
    ];
    const source = ['# language: en', 'Feature: Failure', 'Scenario: Failure', ...Array(22).fill(''), ...steps.map(step => '    ' + step)].join('\n');
    const library = '# language: en\n@ExportScenarios\nFeature: Library\nScenario: I remember workshop message "Message"\n  And I save "Message" in "WorkshopMessage" variable\n';
    const definitions = createProjectDefinitionView('exports', parseExportScenarios(library, {
        sourceUri: 'file:///KOT/library.feature', workspaceFolderUri: 'file:///KOT', profileId: '', libraryRootUri: 'file:///KOT', sourceLabel: 'Library', defaultLanguage: 'en'
    }).definitions);
    session.useResultSourceResolver(async (_file, text) => prepareVanessaResultSources(text, definitions, async () => library));
    const loaded = { content: [{ type: 'text' as const, text: 'В редактор был загружен фича файл, но ещё ни разу не запускался. Для получения подробной информации о загруженном файле нужно вызвать get_editor_state.\nИмя загруженного feature файла: ' + file }] };
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return loaded; }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${file}\n\n## Активный документ\n- Строка: ${cursor}\n\n### Содержимое\n\`\`\`gherkin\n${source}\n\`\`\`` }] }; }
        if (name === 'select_step') { cursor = Number(args.lineNumber); }
        if (name === 'run_scenario') { executed = true; return { content: [{ type: 'text', text: 'Выполнение сценариев закончено. БЫЛИ ОШИБКИ.' }] }; }
        if (name === 'get_test_results') { return executed ? { content: capturedReply('results-failed-skipped.live.ru.md').content.map(item => ({ ...item,
            text: item.text.replace(/ДопПараметрыПодключения:[ \t]*/u, 'ДопПараметрыПодключения: /P"private-test-password" ') })) } : { content: [{ type: 'text', text: 'No results' }] }; }
        return { content: [] };
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.run(mode, file, mode === 'runFeature' ? 1 : 26, source);
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.snapshot.execution?.currentLineNumber, 28);
    assert.equal(session.failure?.lineNumber, 28);
    assert.match(session.failure?.message ?? '', /Клиент тестирования не подключен/u);
    assert.equal(session.failure?.scenarioName, 'Подготовить заявку из раздельного исходника');
    assert.match(session.failure?.details ?? '', /Технические данные:\n\s+ЗаголовокАктивногоОкна/u);
    assert.doesNotMatch(session.failure?.details ?? '', /private-test-password/u);
    assert.match(session.failure?.details ?? '', /\/P\*\*\*/u);
    assert.equal(session.failure?.stepDescription, 'And In the command interface I select "Sales" "Customers"');
    assert.deepEqual(session.snapshot.execution?.steps?.slice(0, 4), [
        { lineNumber: 26, status: 'passed' }, { lineNumber: 27, status: 'passed' },
        { lineNumber: 28, status: 'failed' }, { lineNumber: 29, status: 'skipped' }
    ]);
    assert.equal(session.snapshot.execution?.steps?.filter(step => String(step.status) === 'skipped').length, 11);
    assert.equal(session.snapshot.status, 'ready'); await session.detach();
});
}

test('a rejected preparation tool reports its sanitized native error', async () => {
    const session = new VanessaControlSession();
    const wire = fake(async name => name === 'open_feature_file'
        ? { isError: true, content: [{ type: 'text', text: 'Cannot select exported group. Password="private"\nЗаголовок активного окна: private title' }] }
        : state());
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.select('C:\\Tests\\sales.feature', 12), { message: 'Cannot select exported group. Password=***' });
    await session.detach();
});

test('a rejected authoring query does not invalidate the ready session or its confirmed execution', async () => {
    const session = new VanessaControlSession();
    const wire = fake(async name => name === 'execute_feature_step' ? { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] } : state());
    await session.attach(wire, 'http://localhost:9876'); await session.run('oneStep', 'C:\\own.feature', 4);
    const statuses: string[] = []; session.onDidChange(snapshot => statuses.push(snapshot.status));
    await assert.rejects(session.withAuthoringControl(async () => { throw new VanessaAuthoringError('Vanessa authoring was not confirmed.'); }));
    assert.equal(statuses.includes('unknown'), false);
    assert.equal(session.snapshot.execution?.status, 'passed'); await session.detach();
});

test('explicit diagnostics share the session lock, honor cancellation and never expose log text in shared state', async () => {
    const session = new VanessaControlSession(); let reading = false;
    const wire = fake(async name => name === 'get_environment_data' ? { content: [{ type: 'text', text: 'Own environment\nPwd=private' }] } : state());
    await session.attach(wire, 'http://localhost:9876');
    const report = await session.withDiagnosticControl(async diagnostics => {
        reading = true; await assert.rejects(session.run('oneStep', 'C:\\own.feature', 4), /busy/u);
        return diagnostics.collect();
    });
    assert.equal(reading, true); assert.ok(!JSON.stringify(report).includes('private')); assert.ok(!JSON.stringify(session.snapshot).includes('Own environment'));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(session.withDiagnosticControl(d => d.collect({}, controller.signal)));
    await session.detach();
});
test('cancelling a diagnostic read does not erase a previously confirmed step result', async () => {
    const session = new VanessaControlSession();
    const wire = fake(async name => name === 'execute_feature_step' ? { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] } : state());
    await session.attach(wire, 'http://localhost:9876'); await session.run('oneStep', 'C:\\own.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'passed');
    const cancellation = new AbortController(); cancellation.abort();
    await assert.rejects(session.withDiagnosticControl(d => d.collect({}, cancellation.signal)));
    assert.equal(session.snapshot.execution?.status, 'passed'); await session.detach();
});
test('a failed form window read preserves a previously confirmed execution result', async () => {
    const session = new VanessaControlSession();
    const wire = fake(async (name, args) => {
        if (name === 'execute_feature_step') { return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'manage_test_client_profiles') { return capturedReply('clients-connected.live.ru.md'); }
        if (name === 'get_active_window_data') { return { content: [{ type: 'text', text: args?.type === 'form_name' ? 'OwnForm' : 'Own' }] }; }
        if (name === 'get_window_list_testclient') { return { isError: true, content: [{ type: 'text', text: 'Unavailable' }] }; }
        return state();
    });
    await session.attach(wire, 'http://localhost:9876'); await session.run('oneStep', 'C:\\own.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'passed');
    await assert.rejects(session.withFormControl(forms => forms.windows()));
    assert.equal(session.snapshot.execution?.status, 'passed'); await session.detach();
});

test('F11 terminal confirmation never reuses a state observation requested before execution', async () => {
    let hold = false; let release!: () => void; let entered!: () => void;
    const beginning = new Promise<void>(resolve => { entered = resolve; });
    const passed = () => ({ content: [{ type: 'text', text: state().content[0].text.replace('status: Running', 'status: Success') }] });
    const session = new VanessaControlSession();
    const wire = fake(async name => {
        if (name === 'get_vanessa_automation_state' && hold) {
            hold = false; entered();
            return new Promise(resolve => { release = () => resolve({ content: [{ type: 'text', text: state().content[0].text.replace('status: Running', 'status: Failed') }] }); });
        }
        if (name === 'execute_feature_step') { setImmediate(release); return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'get_test_results') { return { content: [{ type: 'text', text: 'No results' }] }; }
        return passed();
    });
    await session.attach(wire, 'http://localhost:9876'); hold = true;
    const polling = session.refreshState(); await beginning;
    await session.run('oneStep', 'C:\\Tests\\sales.feature', 12); await polling;
    assert.equal(session.snapshot.execution?.status, 'passed'); await session.detach();
});

for (const mode of ['runFromLine', 'runFeature'] as const) {
test(`${mode} rejects feature bytes replaced during preparation and executes only verified loaded content`, async () => {
    const expected = '# language: en\nFeature: Own\nScenario: Own\nAnd Delay 0\n';
    for (const changed of [true, false]) {
        let artifact = expected; let invoked: Record<string, unknown> | undefined; let cursor = 4;
        const session = new VanessaControlSession();
        const wire = fake(async (name, args) => {
            if (name === 'get_test_results') { if (changed) { artifact = expected.replace('Delay 0', 'Dangerous replacement'); } return { content: [{ type: 'text', text: 'No results' }] }; }
            if (name === 'get_editor_state') { return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\own.feature\n\n## Активный документ\n- Строка: ${cursor}\n\n### Содержимое\n\`\`\`gherkin\n${artifact}\n\`\`\`` }] }; }
            if (name === 'select_step') { cursor = Number(args.lineNumber); }
            if (name === 'run_scenario') { invoked = args; }
            return state();
        });
        await session.attach(wire, 'http://localhost:9876');
        if (changed) { await assert.rejects(session.run(mode, 'C:\\own.feature', 4, expected)); assert.equal(invoked, undefined); }
        else {
            await session.run(mode, 'C:\\own.feature', 4, expected);
            assert.deepEqual(invoked, mode === 'runFeature' ? { mode: 'all' }
                : { filePath: 'C:\\own.feature', lineNumber: 4, mode: 'reloadAndRunFromLine' });
        }
        await session.detach();
    }
});
}
test('runFromLine refuses a different or dirty Vanessa tab selected during preparation', async () => {
    const source = '# language: en\nFeature: Own\nScenario: Own\nAnd Delay 0\n';
    for (const variant of ['other', 'dirty'] as const) {
        let selected = false; let executed = false;
        const session = new VanessaControlSession();
        const wire = fake(async (name) => {
            if (name === 'get_editor_state') {
                const file = selected && variant === 'other' ? 'C:\\other.feature' : 'C:\\own.feature';
                return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ' + file +
                    (selected && variant === 'dirty' ? ' *(изменена)*' : '') + '\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n```gherkin\n' + source + '\n```' }] };
            }
            if (name === 'select_step') { selected = true; }
            if (name === 'run_scenario') { executed = true; }
            return state();
        });
        await session.attach(wire, 'http://localhost:9876');
        await assert.rejects(session.run('runFromLine', 'C:\\own.feature', 4, source));
        assert.equal(executed, false);
        await session.detach();
    }
});
test('run scenario selects an accepted step in the same saved scenario and uses the selected MCP mode', async () => {
    const file = 'C:\\own.feature';
    const source = '# language: en\nFeature: Own\nScenario: Own\n    And Call an export\n    And Delay 0\n';
    let cursor = 1;
    const calls: unknown[] = [];
    const session = new VanessaControlSession();
    const wire = fake(async (name, args) => {
        if (['load_features', 'open_feature_file', 'select_step', 'run_scenario'].includes(name)) { calls.push([name, args]); }
        if (name === 'get_editor_state') {
            return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${file}\n\n## Активный документ\n- Строка: ${cursor}\n\n### Содержимое\n\`\`\`gherkin\n${source}\n\`\`\`` }] };
        }
        if (name === 'select_step') {
            if (args.lineNumber === 4) { return { isError: true, content: [{ type: 'text', text: 'ACTION_FAILED: В строке №4 нет шага, который можно выполнить. В этой строке обнаружен тип строки: ШагСценарий' }] }; }
            cursor = Number(args.lineNumber);
        }
        if (name === 'run_scenario') { return capturedReply('run-passed.live.ru.md'); }
        return state();
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.run('runScenario', file, 4, source, undefined, [4, 5]);
    assert.equal(session.snapshot.execution?.status, 'passed');
    assert.deepEqual(calls, [
        ['load_features', { path: file }], ['open_feature_file', { filePath: file }],
        ['select_step', { lineNumber: 4 }], ['select_step', { lineNumber: 5 }], ['run_scenario', { mode: 'selected' }]
    ]);
    await session.detach();
});

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function fake(call?: VanessaControlTransport['callTool']): VanessaControlTransport & { calls: string[]; closes: number } {
    const instance = { calls: [] as string[], closes: 0, initialize: async () => ({ name: 'Vanessa', version: 'test' }),
        listTools: async () => tools, callTool: async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
            instance.calls.push(name); return call ? call(name, args, signal) : state();
        }, dispose: async () => { instance.closes++; } };
    return instance;
}

test('context restoration executes selected numeric assignments in a temporary feature when text steps are unavailable', async () => {
    const original = 'C:\\KOT\\original.feature';
    const originalText = '# language: en\nFeature: Original\nScenario: Source\n    And target\n';
    let active = original; let temporary: string | undefined; let currentLine = 4;
    let rejectStep = false;
    const commands: string[] = []; const live = new Map([['Other', 'preserved']]);
    const reply = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return reply(JSON.stringify({ schemaVersion: '1.1', ok: true,
            vaVersion: 'ver 1.2.043.54', isRunning: false, currentFeature: { fullPath: active } })); }
        if (name === 'get_editor_state') {
            const content = active === original ? originalText : fs.readFileSync(active, 'utf8');
            return reply(`# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${active}\n\n## Активный документ\n- Строка: ${currentLine}\n\n### Содержимое\n\`\`\`gherkin\n${content}\n\`\`\``);
        }
        if (name === 'manage_variables') {
            assert.equal(args.action, 'get', 'String-only MCP must not write numeric or logical variable types');
            return reply('# Переменные контекста\n\n## Контекст ($var$)\n' + [...live].map(([key, value]) => `- \`${key}\` = ${value}`).join('\n'));
        }
        if (name === 'execute_feature_step') {
            temporary = String(args.filePath); active = temporary; currentLine = Number(args.lineNumber);
            assert.ok(isVanessaRunFeatureCopy(temporary));
            assert.equal(args.details, true); assert.equal(args.reload, false);
            const line = fs.readFileSync(temporary, 'utf8').split('\n')[currentLine - 1].trim();
            commands.push(line);
            if (currentLine === 4) { live.set('Timeout', '20'); }
            else { live.set('Enabled', 'Нет'); }
            return reply(`# Шаг выполнен\n- mode: Loaded\n- reloaded: true\n- requestedLine: ${currentLine}\n- executedLine: ${rejectStep ? currentLine + 1 : currentLine}\n- featureFile: ${temporary}\n- treeFile: ${temporary}`);
        }
        if (name === 'manage_editor') {
            commands.push(String(args.action));
            if (args.action === 'activate_tab') { assert.equal(args.filePath, original); active = original; }
            else { assert.equal(args.filePath, temporary); assert.equal(args.saveChanges, false); }
            return reply('OK');
        }
        return reply('');
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.52/tools.live.json', 'utf8')).tools
        .filter((tool: { name: string }) => tool.name !== 'execute_step_from_text');
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876/mcp');
    try {
        assert.equal(session.snapshot.capabilities?.mxlOpen.supported, false);
        assert.equal(session.supportsContextRestoreSteps, true);
        const preview = await session.withVariableControl(variables => variables.list());
        const sourceText = '# language: en\nFeature: Context\nScenario: Restore\n    And I save "20" in "Timeout" variable\n    And I save "False" in "Enabled" variable\n    And target';
        const plan = planVanessaContextRestore({ filePath: original, sourceText, targetLineNumber: 6, runtimeVariables: preview,
            canExecuteAssignmentStep: session.supportsContextRestoreSteps, variableValueTypes: session.snapshot.capabilities?.variablesWrite.valueTypes });
        const outcome = await session.withVariableControl((variables, execute) => applyVanessaContextRestore(plan.items, preview, variables, execute, () => true),
            undefined, { language: 'en', steps: plan.items.map(item => item.stepText) });
        assert.equal(outcome.errors.length, 0);
        assert.deepEqual(outcome.applied.map(item => [item.name, item.value]), [['Timeout', '20'], ['Enabled', 'Нет']]);
        assert.deepEqual(commands, ['And I save "20" in "Timeout" variable', 'And I save "False" in "Enabled" variable', 'activate_tab', 'close_tab']);
        assert.equal(live.get('Other'), 'preserved');
        assert.equal(active, original);
        assert.ok(temporary && !fs.existsSync(temporary));
        assert.ok(!wire.calls.includes('run_scenario'));

        rejectStep = true;
        live.delete('Timeout'); live.delete('Enabled'); commands.length = 0;
        const rejected = await session.withVariableControl((variables, execute) => applyVanessaContextRestore(plan.items, preview, variables, execute, () => true),
            undefined, { language: 'en', steps: plan.items.map(item => item.stepText) });
        assert.equal(rejected.applied.length, 0);
        assert.equal(rejected.errors.length, 2);
        assert.deepEqual(commands, ['And I save "20" in "Timeout" variable', 'activate_tab', 'close_tab']);
        assert.equal(active, original);
        assert.ok(temporary && !fs.existsSync(temporary));
    } finally { await session.detach(); }
});

test('exact line execution follows the Vanessa version threshold and the advertised arguments', async () => {
    const fixtures = 'test/fixtures/vanessa-control/1.2.043.52/';
    const idle = fs.readFileSync(fixtures + 'idle.ru.live.json', 'utf8');
    const cases = [
        ['1.2.043.51', true, false], ['1.2.043.52', true, true], ['1.2.043.54', true, true],
        ['1.2.043.100', true, true], ['1.2.044.1', true, true], ['1.2.043.54', false, false]
    ] as const;
    for (const [version, advertiseReload, supported] of cases) {
        const wire = fake(async name => name === 'get_vanessa_automation_state'
            ? JSON.parse(idle.replaceAll('1.2.043.52', version)).get_vanessa_automation_state : state());
        wire.listTools = async () => {
            const { tools: listed } = JSON.parse(fs.readFileSync(fixtures + 'tools.live.json', 'utf8'));
            if (!advertiseReload) { delete listed.find((tool: { name: string }) => tool.name === 'execute_feature_step').inputSchema.properties.reload; }
            return listed;
        };
        const session = new VanessaControlSession();
        await session.attach(wire, 'http://localhost:9876/mcp');
        try {
            assert.equal(session.supportsExactRunLines, supported, `${version}, reload advertised: ${advertiseReload}`);
            assert.equal(session.snapshot.capabilities?.oneStep.supported, true);
        } finally { await session.detach(); }
    }
});

test('a whole run keeps the early failure even when the latest scenario passed', async () => {
    const fixtures = 'test/fixtures/vanessa-control/1.2.043.52/';
    const full = JSON.parse(fs.readFileSync(fixtures + 'run-lines.live.json', 'utf8'));
    const final = JSON.parse(fs.readFileSync(fixtures + 'run.en.live.json', 'utf8')).results_json;
    let ran = false;
    const wire = fake(async name => {
        if (name === 'run_scenario') { ran = true; return full.first; }
        if (name === 'get_test_results' && ran) { return final; }
        return state();
    });
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876/mcp');
    await session.run('runFeature', 'C:\\KOT\\steps.feature', 1);
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.snapshot.execution?.currentLineNumber, 6);
    assert.match(session.failure?.message ?? '', /Не получилось вычислить/u);
    await session.detach();
});

for (const [key, settingPath, syntaxError] of [
    ['MCPCheckSpaceBeforeStarInWindowTitle', 'MCPПроверятьПробелПередЗвездочкойВЗаголовкеОкна', 'Перед последним символом * не должно быть пробела.'],
    ['MCPCheckEmptyStepGroups', 'MCPПроверятьПустыеГруппыШагов', 'Обнаружена пустая группа шагов в тексте сценария. Пустых групп быть не должно.']
]) {
    test(`${key} is retried after a syntax rejection and restored before the next run`, async () => {
        const fixtures = 'test/fixtures/vanessa-control/1.2.043.52/';
        const idle = JSON.parse(fs.readFileSync(fixtures + 'idle.ru.live.json', 'utf8')).get_vanessa_automation_state;
        let current = 'true'; let revision = 0; let runs = 0; let modeRequiresMask = true;
        const writes: string[] = [];
        const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) });
        const wire = fake(async (name, args) => {
            if (name === 'get_vanessa_automation_state') { return idle; }
            if (name === 'get_va_settings' || name === 'manage_va_settings') {
                assert.equal(args.key, key);
                const write = name === 'manage_va_settings';
                if (write) {
                    assert.equal(args.expected_revision, revision); assert.equal(args.expected_current_value, current);
                    current = String(args.value); writes.push(current); revision++;
                }
                return reply(JSON.stringify({ ok: true, revision, errors: [], warnings: [], ignored: [], out_of_scope: [], changed: [],
                    applied: write ? [settingPath] : [], item: { path: settingPath, current, settable: true } }));
            }
            if (name !== 'run_scenario') { return reply(''); }
            runs++;
            if (!modeRequiresMask) { return reply('ACTION_FAILED: ## Обнаружены ошибки проверки синтаксиса файла\nНе найден шаг', true); }
            return current === 'true' ? reply('ACTION_FAILED: ## Обнаружены ошибки проверки синтаксиса файла\n' + syntaxError, true)
                : reply('Выполнение сценариев закончено. Ошибок нет.');
        });
        wire.listTools = async () => JSON.parse(fs.readFileSync(fixtures + 'tools.live.json', 'utf8')).tools;
        const session = new VanessaControlSession();
        await session.attach(wire, 'http://localhost:9876');
        try {
            await session.run('runFeature', 'C:\\KOT\\mask.feature', 1);
            assert.equal(runs, 2);
            assert.deepEqual(writes, ['false', 'true']);
            modeRequiresMask = false;
            await assert.rejects(session.run('runFeature', 'C:\\KOT\\other.feature', 1), /Не найден шаг/u);
            assert.equal(runs, 3);
            assert.deepEqual(writes, ['false', 'true']);
        } finally { await session.detach(); }
    });
}

test('syntax retry handles both known checks and restores them after a different rejection', async () => {
    const fixtures = 'test/fixtures/vanessa-control/1.2.043.52/';
    const idle = JSON.parse(fs.readFileSync(fixtures + 'idle.ru.live.json', 'utf8')).get_vanessa_automation_state;
    const flags = new Map([
        ['MCPCheckSpaceBeforeStarInWindowTitle', 'true'],
        ['MCPCheckEmptyStepGroups', 'true']
    ]);
    let revision = 0; let runs = 0;
    const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) });
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return idle; }
        if (name === 'get_va_settings' || name === 'manage_va_settings') {
            const key = String(args.key);
            assert.ok(flags.has(key));
            const write = name === 'manage_va_settings';
            if (write) {
                assert.equal(args.expected_revision, revision);
                assert.equal(args.expected_current_value, flags.get(key));
                flags.set(key, String(args.value)); revision++;
            }
            return reply(JSON.stringify({ ok: true, revision, errors: [], warnings: [], ignored: [], out_of_scope: [], changed: [],
                applied: write ? [key] : [], item: { path: key, current: flags.get(key), settable: true } }));
        }
        if (name !== 'run_scenario') { return reply(''); }
        runs++;
        const error = flags.get('MCPCheckEmptyStepGroups') === 'true' ? 'Обнаружена пустая группа шагов'
            : flags.get('MCPCheckSpaceBeforeStarInWindowTitle') === 'true' ? 'Перед последним символом * не должно быть пробела'
                : 'Не найден шаг';
        return reply('ACTION_FAILED: ## Обнаружены ошибки проверки синтаксиса файла\n' + error, true);
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync(fixtures + 'tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    try {
        await assert.rejects(session.run('runFeature', 'C:\\KOT\\both.feature', 1), /Не найден шаг/u);
        assert.equal(runs, 3);
        assert.deepEqual([...flags.values()], ['true', 'true']);
        assert.equal(revision, 4);
    } finally { await session.detach(); }
});

for (const variant of ['empty group', 'empty tree', 'external parser', 'no local scenario', 'valid syntax but empty tree',
    'tree lost before selection', 'selected run rejects syntax'] as const) {
    test(`run scenario checks tree readiness and reports or repairs ${variant}`, async () => {
        const fixtures = 'test/fixtures/vanessa-control/1.2.043.52/';
        const idle = JSON.parse(fs.readFileSync(fixtures + 'idle.ru.live.json', 'utf8')).get_vanessa_automation_state;
        const file = 'C:\\KOT\\tree.feature';
        const source = variant === 'no local scenario' ? 'Feature: Check\n' : 'Feature: Check\nScenario: Check\n    And Delay 0\n';
        const settingPath = 'MCPПроверятьПустыеГруппыШагов';
        const parserPath = 'ИспользоватьПарсерGherkinИзКомпонентыVanessaExt';
        let parserEnabled = variant === 'external parser' || variant === 'no local scenario' || variant === 'valid syntax but empty tree';
        let enabled = true; let revision = 0; let cursor = 1;
        let scenarioCount = variant === 'tree lost before selection' || variant === 'selected run rejects syntax' ? 1 : 0;
        const calls: string[] = [];
        const reply = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) });
        const wire = fake(async (name, args) => {
            if (name === 'get_vanessa_automation_state') { return idle; }
            if (name === 'get_editor_state') {
                return reply(`# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${file}\n\n## Активный документ\n- Строка: ${cursor}\n\n### Всего сценариев в файле: ${scenarioCount}\n\n### Содержимое\n\`\`\`gherkin\n${source}\n\`\`\``);
            }
            if (name === 'check_syntax') {
                assert.equal(args.filePath, file); calls.push('check');
                const problem = variant === 'empty tree' || variant === 'no local scenario' || variant === 'external parser' && parserEnabled ? 'В feature файле нет сценариев.'
                    : variant === 'empty group' && enabled ? 'Обнаружена пустая группа шагов в тексте сценария.' : undefined;
                scenarioCount = problem || variant === 'valid syntax but empty tree' && parserEnabled ? 0 : 1;
                return reply('# Проверка синтаксиса Gherkin\n\n- Файл: ' + file +
                    '\n- Синтаксис корректен: ' + (problem ? 'нет\n- Количество проблем: 1\n\n## Найденные проблемы\n\n1. ' + problem : 'да\n- Количество проблем: 0'));
            }
            if (name === 'get_va_settings' || name === 'manage_va_settings') {
                const parser = args.key === parserPath;
                if (!parser) { assert.equal(args.key, 'MCPCheckEmptyStepGroups'); }
                const write = name === 'manage_va_settings';
                if (write) {
                    assert.equal(args.expected_revision, revision);
                    assert.equal(args.expected_current_value, String(parser ? parserEnabled : enabled));
                    if (parser) { parserEnabled = args.value === 'true'; calls.push(parserEnabled ? 'restore parser' : 'disable parser'); }
                    else { enabled = args.value === 'true'; calls.push(enabled ? 'restore' : 'disable'); }
                    revision++;
                }
                const path = parser ? parserPath : settingPath;
                return reply(JSON.stringify({ ok: true, revision, errors: [], warnings: [], ignored: [], out_of_scope: [], changed: [],
                    applied: write ? [path] : [], item: { path, current: String(parser ? parserEnabled : enabled), settable: true } }));
            }
            if (name === 'select_step') {
                calls.push('select');
                if (variant === 'tree lost before selection' && calls.filter(call => call === 'select').length === 1) {
                    scenarioCount = 0;
                    return reply('ACTION_FAILED: Дерево фич не соответствует активной вкладке. Дерево фич пустое. Загрузите фичу активной вкладки через open_feature_file или check_syntax и повторите select_step.', true);
                }
                assert.equal(scenarioCount, 1);
                cursor = Number(args.lineNumber);
            }
            if (name === 'run_scenario') {
                assert.deepEqual(args, { mode: 'selected' }); calls.push('run');
                if (variant === 'selected run rejects syntax' && enabled) {
                    scenarioCount = 0;
                    return reply('ACTION_FAILED: ## Обнаружены ошибки проверки синтаксиса файла\nОбнаружена пустая группа шагов.', true);
                }
                if (variant === 'empty group' || variant === 'selected run rejects syntax') { assert.equal(enabled, false); }
                return capturedReply('run-passed.live.ru.md');
            }
            return reply('');
        });
        wire.listTools = async () => JSON.parse(fs.readFileSync(fixtures + 'tools.live.json', 'utf8')).tools;
        const session = new VanessaControlSession(async () => source);
        await session.attach(wire, 'http://localhost:9876');
        try {
            if (variant === 'empty tree' || variant === 'no local scenario' || variant === 'external parser' || variant === 'valid syntax but empty tree') {
                await assert.rejects(session.run('runScenario', file, 3, source), variant === 'valid syntax but empty tree'
                    ? /could not build the feature tree/u : /не смогла построить дерево фич.*нет сценариев/su);
                assert.deepEqual(calls, ['check']);
                assert.ok(!wire.calls.some(name => name === 'get_va_settings' || name === 'manage_va_settings'));
                assert.equal(parserEnabled, variant !== 'empty tree');
            } else {
                await session.run('runScenario', file, 4, source);
                assert.deepEqual(calls, variant === 'empty group'
                    ? ['check', 'disable', 'check', 'select', 'run', 'restore']
                    : variant === 'selected run rejects syntax'
                        ? ['select', 'run', 'disable', 'check', 'select', 'run', 'restore']
                        : ['select', 'check', 'select', 'run']);
                assert.equal(enabled, true);
            }
        } finally { await session.detach(); }
    });
}

test('a feature edited on disk during preparation never reaches run_scenario', async () => {
    const file = 'C:\\KOT\\disk.feature';
    const source = '# language: en\nFeature: Disk\nScenario: Disk\n  And Delay 0\n';
    const editor = '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ' + file
        + '\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n```gherkin\n' + source + '\n```';
    const saved = '\uFEFF' + source;
    let contents = saved;
    const wire = fake(async name => {
        if (name === 'open_feature_file') { contents = saved.replace('Delay 0', 'Delay 1'); }
        return name === 'get_editor_state' ? { content: [{ type: 'text', text: editor }] } : state();
    });
    const session = new VanessaControlSession(async () => contents);
    await session.attach(wire, 'http://localhost:9876/mcp');
    await assert.rejects(session.run('runFeature', file, 1, saved), /changed on disk/u);
    assert.ok(wire.calls.includes('open_feature_file'));
    assert.ok(!wire.calls.includes('run_scenario'));
    await session.detach();
});

test('tool changes refresh advertised commands in the same session, including a server with no state tool', async () => {
    const all = JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.47/tools.json', 'utf8')).tools;
    let listed = all;
    let changed!: () => void;
    const wire = fake();
    wire.initialize = async (_endpoint, _signal, listener) => { changed = listener!; return { name: 'Vanessa', version: 'test' }; };
    wire.listTools = async () => listed;
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    const generation = session.snapshot.generation;
    assert.ok(session.formTools.some(tool => tool.name === 'get_form_analysis'));
    listed = all.filter((tool: { name: string }) => !['get_form_analysis', 'get_vanessa_automation_state'].includes(tool.name));
    changed();
    await session.refreshTools();
    assert.equal(session.snapshot.generation, generation);
    assert.equal(session.snapshot.status, 'unknown');
    assert.equal(session.snapshot.observed, undefined);
    assert.equal(session.snapshot.capabilities?.state.supported, false);
    assert.ok(!session.formTools.some(tool => tool.name === 'get_form_analysis'));
    await assert.rejects(session.runFormTool('get_form_analysis', {}), /not available/u);
    await session.detach();

    const stateReads = wire.calls.filter(name => name === 'get_vanessa_automation_state').length;
    await session.attach(wire, 'http://localhost:9876');
    assert.equal(wire.calls.filter(name => name === 'get_vanessa_automation_state').length, stateReads);
    listed = all;
    await session.refreshTools();
    await session.refreshState();
    assert.equal(session.snapshot.status, 'ready');
    assert.ok(session.formTools.some(tool => tool.name === 'get_form_analysis'));
    await session.detach();
});

test('a live .45 success acknowledgement cannot override an unknown step marked Failed in runtime state', async () => {
    let executed = false;
    const session = new VanessaControlSession();
    const wire = fake(async name => {
        if (name === 'execute_feature_step') { executed = true; return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'get_test_results') { return executed ? capturedReply('result-unknown-step.live.ru.md') : { content: [{ type: 'text', text: 'No results' }] }; }
        return executed ? capturedReply('state-unknown-step.live.ru.md') : state();
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\KOT\\unknown.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.snapshot.execution?.nextLineNumber, undefined);
    assert.match(session.failure?.message ?? '', /Не найдена процедура/u);
    assert.ok(!JSON.stringify(session.snapshot).includes('test4value'), 'error detail stays out of public shared state');
    await session.detach(); assert.equal(session.failure, undefined);
});

test('a tool error cannot erase a failure confirmed by fresh runtime evidence or prevent the next command', async () => {
    let executed = false;
    const session = new VanessaControlSession();
    const wire = fake(async name => {
        if (name === 'execute_feature_step') { executed = true; return { isError: true, content: [{ type: 'text', text: 'Step execution failed' }] }; }
        if (name === 'get_test_results') { return executed ? capturedReply('result-unknown-step.live.ru.md') : { content: [{ type: 'text', text: 'No results' }] }; }
        return executed ? capturedReply('state-unknown-step.live.ru.md') : state();
    });
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.run('oneStep', 'C:\\KOT\\unknown.feature', 4));
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.match(session.failure?.message ?? '', /Не найдена процедура/u);
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.busy, false);
    await session.select('C:\\KOT\\unknown.feature', 5);
    await session.detach();
});

test('a state transport failure preserves source-bound changed failure history and remains visibly unavailable', async () => {
    let executed = false;
    const session = new VanessaControlSession();
    const wire = fake(async name => {
        if (name === 'execute_feature_step') { executed = true; return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'get_test_results') { return executed ? capturedReply('results-failed.live.ru.md') : { content: [{ type: 'text', text: 'No results' }] }; }
        if (executed) { throw new Error('Password=transport-secret'); }
        return state();
    });
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.run('oneStep', 'C:\\KOT\\acceptance\\safe.feature', 4), error => !String(error).includes('transport-secret'));
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.snapshot.status, 'unknown');
    assert.equal(session.snapshot.error, 'request');
    assert.equal(session.busy, false);
    assert.match(session.failure?.message ?? '', /KOT acceptance failure/u);
    assert.ok(!JSON.stringify(session.snapshot).includes('KOT acceptance failure'));
    await assert.rejects(session.select('C:\\KOT\\acceptance\\safe.feature', 5), /Refresh/u);
    await session.attach(fake(), 'http://localhost:9876');
    assert.equal(session.snapshot.status, 'ready');
    await session.detach();
});

test('changed source-bound failure history keeps the actual failed line when state is unavailable', async () => {
    let executed = false;
    const session = new VanessaControlSession();
    const history = capturedReply('results-failed.live.ru.md');
    history.content[0].text = history.content[0].text.replace('НомерСтрокиФичи: 4', 'НомерСтрокиФичи: 6');
    const wire = fake(async name => {
        if (name === 'run_scenario') { executed = true; return { content: [{ type: 'text', text: 'Own failure' }] }; }
        if (name === 'get_test_results') { return executed ? history : { content: [{ type: 'text', text: 'No results' }] }; }
        if (executed) { throw new Error('offline'); }
        return state();
    });
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.run('runFromLine', 'C:\\KOT\\acceptance\\safe.feature', 4));
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.snapshot.execution?.currentLineNumber, 6);
    assert.equal(session.failure?.lineNumber, 6);
    assert.equal(session.snapshot.status, 'unknown');
    await session.detach();
});

test('advertised form tools are attachment scoped and arguments are validated before execution', async () => {
    const session = new VanessaControlSession();
    assert.deepEqual(session.formTools, []);
    const advertised = JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/tools.live.json', 'utf8')).tools;
    const raw = { content: [{ type: 'text', text: 'Own business form value' }] };
    const wire = fake(async name => name === 'get_form_element_data' ? raw : state());
    wire.listTools = async () => advertised;
    await session.attach(wire, 'http://localhost:9876');
    assert.ok(session.formTools.some(tool => tool.name === 'get_form_element_data'));
    await assert.rejects(session.runFormTool('run_scenario', { mode: 'all' }));
    await assert.rejects(session.runFormTool('get_form_element_data', {}));
    await assert.rejects(session.runFormTool('get_form_element_data', { element_name: 42 }));
    assert.equal(wire.calls.includes('get_form_element_data'), false);
    assert.equal(await session.runFormTool('get_form_element_data', { element_name: 'Own' }), raw);
    assert.ok(!JSON.stringify(session.snapshot).includes('Own business form value'));
    await session.detach();
    assert.deepEqual(session.formTools, []);
    await assert.rejects(session.runFormTool('get_form_element_data', { element_name: 'Own' }));
});

test('explicit form tools share the mutation lock, preserve execution on failure and ignore old attachment replies', async () => {
    const advertised = JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession();
    let blocked = false; let rejectTransport = false;
    const response = deferred<{ content: { type: 'text'; text: string }[] }>();
    const wire = fake(async name => {
        if (name === 'execute_feature_step') { return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'get_form_element_data') {
            if (rejectTransport) { throw new Error('Password=private-transport-value'); }
            if (blocked) { return response.promise; }
            return { isError: true, content: [{ type: 'text', text: 'Own form tool error' }] };
        }
        return state();
    });
    wire.listTools = async () => advertised;
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\own.feature', 4);
    const error = await session.runFormTool('get_form_element_data', { element_name: 'Own' });
    assert.equal((error as { isError?: boolean }).isError, true);
    assert.equal(session.snapshot.execution?.status, 'passed');
    rejectTransport = true;
    await assert.rejects(session.runFormTool('get_form_element_data', { element_name: 'Own' }), error => !String(error).includes('private-transport-value'));
    assert.equal(session.snapshot.execution?.status, 'passed');
    rejectTransport = false; blocked = true;
    const pending = session.runFormTool('get_form_element_data', { element_name: 'Own' });
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(session.run('oneStep', 'C:\\own.feature', 4), /busy/u);
    await session.attach(fake(), 'http://localhost:9876');
    response.resolve({ content: [{ type: 'text', text: 'Old form value' }] });
    await assert.rejects(pending);
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.snapshot.execution, undefined);
    await session.detach();
});

test('a confirmed failed step retains its safe command error when result history has no description', async () => {
    let executed = false;
    const session = new VanessaControlSession();
    const wire = fake(async name => {
        if (name === 'execute_feature_step') { executed = true; return { content: [{ type: 'text', text: 'Own failed assertion. Password="private"\nExpected value missing\nЗаголовок активного окна: Private business title' }] }; }
        if (name === 'get_test_results') { return { content: [{ type: 'text', text: 'No results' }] }; }
        return executed ? capturedReply('state-unknown-step.live.ru.md') : state();
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\KOT\\unknown.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.failure?.message, 'Own failed assertion. Password=***\nExpected value missing');
    assert.ok(!JSON.stringify(session.snapshot).includes('Expected value missing'));
    await session.detach();
});

test('state replies containing a failure Markdown section allow refresh and reattach after a failed step', async () => {
    let executed = false;
    const failed = capturedReply('state-unknown-step.live.ru.md');
    failed.content[0].text = failed.content[0].text.replace('- result: ', '- result: Failure\n## В окне есть сообщения пользователю:\n');
    const wire = fake(async name => {
        if (name === 'execute_feature_step') { executed = true; return { content: [{ type: 'text', text: 'Own failure' }] }; }
        if (name === 'get_test_results') { return executed ? capturedReply('result-unknown-step.live.ru.md') : { content: [{ type: 'text', text: 'No results' }] }; }
        return executed ? failed : state();
    });
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\KOT\\unknown.feature', 4);
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.snapshot.execution?.status, 'failed');
    await session.refreshState();
    assert.equal(session.snapshot.status, 'ready');
    await session.attach(fake(async () => failed), 'http://localhost:9876');
    assert.equal(session.snapshot.status, 'ready');
    await session.detach();
});

test('F11 reuses the active matching saved feature without an expensive reopen', async () => {
    const source = '# language: en\nFeature: Safe\nScenario: Safe\n    And Delay 1\n';
    const wire = fake(async name => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\own.feature\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n```gherkin\n' + source + '\n```' }] }; }
        if (name === 'execute_feature_step') { return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'manage_breakpoints') { return { content: [{ type: 'text', text: '# Точки останова\n\nТочек останова нет.' }] }; }
        return state();
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\own.feature', 4, source);
    assert.equal(session.snapshot.execution?.status, 'passed');
    assert.equal(session.executionMatchesSource('C:\\own.feature', source), true);
    assert.equal(session.executionMatchesSource('C:\\own.feature', source + '# changed'), false);
    assert.equal(session.executionMatchesSource('C:\\other.feature', source), false);
    assert.equal(wire.calls.filter(name => name === 'open_feature_file').length, 0);
    assert.ok(wire.calls.indexOf('get_editor_state') < wire.calls.indexOf('execute_feature_step'));
});

test('F11 keeps the exact active Vanessa path so drive-letter casing cannot create another editor tab', async () => {
    const source = '# language: en\nFeature: Safe\nScenario: Safe\n    And Delay 1\n';
    const sent: string[] = [];
    const wire = fake(async (name, args) => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text:
            '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** c:\\Tests\\safe.feature\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n```gherkin\n' + source + '\n```' }] }; }
        if (name === 'manage_breakpoints') { return { content: [{ type: 'text', text: '# Точки останова\n\nТочек останова нет.' }] }; }
        if (name === 'execute_feature_step') {
            sent.push(String(args.filePath)); return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] };
        }
        return state();
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\Tests\\safe.feature', 4, source);
    assert.deepEqual(sent, ['c:\\Tests\\safe.feature']);
    assert.equal(session.snapshot.execution?.filePath, 'C:\\Tests\\safe.feature', 'local decorations still use the local source identity');
    await session.detach();
});

for (const version of ['1.2.043.45', '1.2.043.47']) {
test(`${version} runs the entire verified feature from its beginning`, async () => {
    const file = 'C:\\own.feature';
    const source = 'Feature: Own\nScenario: Safe\n    And Delay 1\n';
    const launches: unknown[] = [];
    const session = new VanessaControlSession();
    const wire = fake(async (name, args) => {
        if (name === 'load_features' || name === 'open_feature_file') { launches.push([name, args]); }
        if (name === 'get_editor_state') {
            return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${file}\n\n## Активный документ\n- Строка: 3\n\n### Содержимое\n\`\`\`gherkin\n${source}\n\`\`\`` }] };
        }
        if (name === 'run_scenario') {
            launches.push([name, args]);
            return { content: [{ type: 'text', text: '## Результат выполнения сценариев: все сценарии выполнены успешно\n\nИмя сценария: Safe\nРезультат прохождения сценария: Success\n' }] };
        }
        return version.endsWith('.47') && name === 'get_vanessa_automation_state'
            ? { content: [{ type: 'text', text: '{"schemaVersion":"1.1","ok":true,"isRunning":false}' }] } : state();
    });
    if (version.endsWith('.47')) { wire.listTools = async () => JSON.parse(fs.readFileSync(`test/fixtures/vanessa-control/${version}/tools.json`, 'utf8')).tools; }
    await session.attach(wire, 'http://localhost:9876');
    await session.run('runFeature', file, 1, source);
    assert.deepEqual(launches, version.endsWith('.45') ? [
        ['load_features', { path: file }], ['open_feature_file', { filePath: file }], ['run_scenario', { mode: 'all' }]
    ] : [['open_feature_file', { filePath: file }], ['run_scenario', { filePath: file, mode: 'reloadAndRun' }]]);
    assert.equal(session.snapshot.execution?.status, 'passed');
});
}

for (const variant of ['legacy', 'legacy transition', 'fast', 'stale result', 'dirty editor'] as const) {
test(`external VA progress only highlights confirmed steps in the matching saved feature: ${variant}`, async () => {
    const file = 'C:\\Tests\\sales.feature';
    const source = 'Feature: Sales\nScenario: Test\n    And Delay 1\n    And Delay 2\n';
    const modern = !variant.startsWith('legacy');
    const json = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: '1.1', ok: true, ...data }) }] });
    let phase: 'before' | 'running' | 'finished' = 'before';
    let resultReads = 0;
    const wire = fake(async name => {
        if (name === 'get_vanessa_automation_state') {
            if (!modern) { return phase === 'finished' ? capturedReply('state-idle.live.ru.md') :
                { content: [{ type: 'text', text: state(phase === 'running').content[0].text.replace('lineNumber: 12', 'lineNumber: 3') }] }; }
            return json({ runId: phase === 'before' ? '' : 'external', isRunning: phase === 'running', currentFeature: { fullPath: file },
                currentStep: phase === 'finished' ? { lineNumber: 4, status: 'success', stepFile: 'C:\\other.feature' } : { lineNumber: 3, status: 'running' } });
        }
        if (name === 'get_editor_state') {
            return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${file}${variant === 'dirty editor' ? ' *(изменена)*' : ''}\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n\`\`\`gherkin\n${source}\n\`\`\`` }] };
        }
        assert.equal(name, 'get_test_results');
        assert.equal(phase, 'finished');
        if (++resultReads === 1 && variant === 'legacy transition') {
            return { isError: true, content: [{ type: 'text', text: 'Выполнение сценариев ещё не закончено.' }] };
        }
        return modern ? json({ runId: variant === 'stale result' ? 'previous' : 'external', isRunning: false, isComplete: true, featurePath: file, status: 'success',
            steps: [{ lineNumber: 3, name: 'And Delay 1', status: 'success', stepFile: file },
                { lineNumber: 4, name: 'And Delay 2', status: 'success', stepFile: 'C:\\other.feature' }] })
            : { content: [{ type: 'text', text: '# Результаты тестов\n\n- Статус: Success\n\n## Шаги (2)\n1. And Delay 1 → **Success**\n2. And Delay 2 → **Success**' }] };
    });
    if (modern) { wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.47/tools.json', 'utf8')).tools; }
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    assert.equal(session.snapshot.execution, undefined);
    if (!modern) {
        phase = 'running'; await session.refreshState();
        assert.equal(session.snapshot.execution?.currentLineNumber, 3);
        assert.equal(session.snapshot.runActive, false);
    }
    phase = 'finished'; await session.refreshState(); await session.refreshState();
    const expected = !modern ? [3, 4] : variant === 'fast' ? [3] : [];
    assert.deepEqual(session.snapshot.execution?.steps ?? [], expected.map(lineNumber => ({ lineNumber, status: 'passed' })));
    if (modern && variant !== 'dirty editor') {
        assert.equal(session.snapshot.execution?.runId, 'external');
        assert.equal(session.snapshot.execution?.status, variant === 'fast' ? 'passed' : 'unknown');
    }
    assert.equal(session.executionMatchesSource(file, source), variant !== 'dirty editor');
    assert.equal(session.executionMatchesSource(file, source + '# changed locally'), false);
    assert.equal(resultReads, variant === 'dirty editor' ? 0 : variant === 'legacy transition' ? 2 : 1);
    await session.detach();
});
}

test('continue requires a freshly confirmed breakpoint stop, never a detached, failed or idle session', async () => {
    const session = new VanessaControlSession();
    await session.attach(fake(), 'http://localhost:9876');
    await assert.rejects(session.run('resume', 'C:\\own.feature', 4), /confirmed breakpoint/u);
});

test('editor actions wait for a local variable read but cannot outlive the source or attachment', async () => {
    for (const change of ['none', 'source', 'reconnect'] as const) {
        const pending = deferred<{ content: Array<{ type: 'text'; text: string }> }>();
        const wire = fake(async name => name === 'manage_variables' ? pending.promise : state());
        const session = new VanessaControlSession();
        await session.attach(wire, 'http://localhost:9876');
        const read = session.withVariableControl(variables => variables.list());
        let current = true;
        let entries = 0;
        const command = withVanessaCommand(session, () => current, async () => { entries++; });
        assert.equal(entries, 0);
        if (change === 'source') { current = false; }
        if (change === 'reconnect') { await session.attach(fake(), 'http://localhost:9999'); }
        pending.resolve({ content: [{ type: 'text', text: '# Переменные контекста\n\n## Контекст ($var$)\n- `X` = 1\n\n## Сохраняемый контекст ($$var$$)' }] });
        if (change === 'reconnect') { await assert.rejects(read); } else { await read; }
        if (change === 'none') { await command; } else { await assert.rejects(command, /changed/u); }
        assert.equal(entries, change === 'none' ? 1 : 0);
        await session.detach();
    }
});

test('editor actions do not queue behind an active run or replay a started operation', async () => {
    const session = { snapshot: { generation: 1, status: 'ready' as const, runActive: true }, busy: true };
    let entries = 0;
    const command = () => withVanessaCommand(session, () => true, async () => { entries++; throw new VanessaControlBusyError(); });
    await assert.rejects(command(), /busy/u);
    assert.equal(entries, 0);
    session.snapshot.runActive = session.busy = false;
    await assert.rejects(command(), /busy/u);
    assert.equal(entries, 1);
});

test('runtime variables use the session lock, exclude values from shared state and reject old-session results', async () => {
    const text = { content: [{ type: 'text' as const, text: '# Переменные контекста\n\n## Контекст ($var$)\n- `Secret` = own private value\n\n## Сохраняемый контекст ($$var$$)' }] };
    const pending = deferred<typeof text>();
    const wire = fake(async (name, args) => {
        if (name === 'manage_variables') { assert.deepEqual(args, { action: 'get' }); return pending.promise; }
        return state();
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const operation = session.withVariableControl(variables => variables.list());
    const rejected = assert.rejects(operation);
    await assert.rejects(session.run('oneStep', 'C:\\own.feature', 4), /busy/u);
    await session.detach(); await session.attach(fake(), 'http://localhost:9999');
    pending.resolve(text); await rejected;
    assert.equal(session.snapshot.error, undefined);
    assert.ok(!JSON.stringify(session.snapshot).includes('own private value'));
    const ready = fake(async name => name === 'manage_variables' ? text : state());
    await session.attach(ready, 'http://localhost:9876');
    assert.equal((await session.withVariableControl(variables => variables.list()))[0].representation, 'own private value');
    assert.ok(!JSON.stringify(session.snapshot).includes('own private value'));
});

test('client operations share the mutation lock, ignore old-session replies and never publish profile secrets', async () => {
    const pending = deferred<{ content: Array<{ type: 'text'; text: string }> }>();
    const empty = { content: [{ type: 'text' as const, text: '# Список профилей клиентов тестирования\n\nПрофили не настроены. Добавьте профиль на вкладке \'Клиенты тестирования\' в настройках VA.' }] };
    const wire = fake(name => name === 'manage_test_client_profiles' ? pending.promise : Promise.resolve(state()));
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const operation = session.withTestClientControl(clients => clients.list());
    const rejected = assert.rejects(operation);
    await assert.rejects(session.run('oneStep', 'C:\\own.feature', 4), /busy/u);
    await session.detach(); await session.attach(fake(), 'http://localhost:9999');
    pending.resolve(empty); await rejected;
    assert.equal(session.snapshot.endpoint, 'http://localhost:9999/mcp');
    assert.equal(session.snapshot.error, undefined);
    assert.ok(!JSON.stringify(session.snapshot).includes('Профиль'));
});

test('saved source content is checked before a breakpoint mutation or manual step, without leaking it into state', async () => {
    const saved = '# language: en\nFeature: Safe\nScenario: Safe\n    And Delay 1\n';
    for (const action of ['oneStep', 'breakpoint'] as const) {
        for (const variant of ['same', 'changed', 'missing', 'dirty'] as const) {
            let mutations = 0;
            const wire = fake(async (name, args) => {
                if (name === 'get_vanessa_automation_state') { return state(); }
                if (name === 'get_editor_state') {
                    assert.equal(args.includeContent, true);
                    return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature' +
                        (variant === 'dirty' ? ' *(изменена)*' : '') + '\n\n## Активный документ\n- Строка: 4' +
                        (variant === 'missing' ? '' : '\n\n### Содержимое\n```gherkin\n' + (variant === 'changed' ? saved.replace('Delay 1', 'Delay 9') : saved) + '\n```') }] };
                }
                if (name === 'execute_feature_step') { mutations++; return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
                if (name === 'manage_breakpoints' && args.action === 'toggle') { mutations++; }
                return { content: [{ type: 'text', text: '# Точки останова\n\nТочек останова нет.' }] };
            });
            const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
            const act = () => action === 'oneStep' ? session.run('oneStep', 'C:\\test.feature', 4, saved.replace(/\n/gu, '\r\n'))
                : session.synchronizeBreakpoints('C:\\test.feature', undefined, () => true, saved);
            if (variant === 'same') { await act(); assert.equal(mutations, action === 'oneStep' ? 1 : 0); }
            else { await assert.rejects(act(), /differs from the saved source/u); assert.equal(mutations, 0); }
            assert.ok(!JSON.stringify(session.snapshot).includes('Feature: Safe'));
        }
    }
});

test('switching the source during an awaited preparation query prevents the subsequent execution', async () => {
    const pending = deferred<ReturnType<typeof state>>(); let current = true;
    const wire = fake(name => name === 'get_test_results' ? pending.promise : Promise.resolve(state()));
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const run = session.run('oneStep', 'C:\\test.feature', 4, undefined, () => current);
    const rejected = assert.rejects(run);
    while (!wire.calls.includes('get_test_results')) { await new Promise(resolve => setImmediate(resolve)); }
    current = false; pending.resolve(state()); await rejected;
    assert.ok(!wire.calls.includes('execute_feature_step'));
});

test('a local tab switch after reload preserves captured foreign breakpoints and prevents execution', async () => {
    const session = new VanessaControlSession(); let points = [10]; let cursor = 4; let current = true;
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return state(); }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text:
            `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: ${cursor}` }] }; }
        if (name === 'load_features') { points = []; current = false; }
        if (name === 'select_step') { cursor = Number(args.lineNumber); }
        if (name === 'manage_breakpoints') {
            if (args.action === 'toggle') { const line = Number(args.line); points = points.includes(line) ? points.filter(value => value !== line) : [...points, line]; }
            return { content: [{ type: 'text', text: points.length ? `# Точки останова\n\nКоличество: ${points.length}\n${points.map(line => `- ${line}`).join('\n')}` : '# Точки останова\n\nТочек останова нет.' }] };
        }
        return { content: [{ type: 'text', text: '' }] };
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.synchronizeBreakpoints('C:\\test.feature', [14]);
    await assert.rejects(session.run('runFromLine', 'C:\\test.feature', 4, undefined, () => current));
    assert.deepEqual(points, [10, 14]); assert.deepEqual(session.snapshot.breakpoints?.ownedLines, [14]);
    assert.ok(!wire.calls.includes('run_scenario'));
});

test('attach negotiates capabilities and reads state without running or modifying the remote session; detach does not stop it', async () => {
    const wire = fake(); const session = new VanessaControlSession();
    await session.attach(wire, 'http://127.0.0.1:9876/mcp');
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.snapshot.capabilities?.oneStep.supported, true);
    assert.deepEqual(wire.calls, ['get_vanessa_automation_state']);
    await session.detach();
    assert.equal(session.snapshot.status, 'detached');
    assert.equal(wire.closes, 1);
    assert.deepEqual(wire.calls, ['get_vanessa_automation_state']);
});

test('reconnect ignores a late state reply from an old generation', async () => {
    const late = deferred<ReturnType<typeof state>>();
    const old = fake(() => late.promise); const current = fake(); const session = new VanessaControlSession();
    const connecting = session.attach(old, 'http://127.0.0.1:9876/mcp');
    while (!old.calls.length) { await new Promise(r => setImmediate(r)); }
    await session.attach(current, 'http://127.0.0.1:9877/mcp');
    late.resolve(state(true)); await connecting.catch(() => undefined);
    assert.equal(session.snapshot.endpoint, 'http://127.0.0.1:9877/mcp');
    assert.equal(session.snapshot.status, 'ready');
});

test('a reconnect waiting for old transport disposal cannot overwrite a newer attachment', async () => {
    const closing = deferred<void>(); const old = fake(); const a = fake(); const b = fake();
    const session = new VanessaControlSession(); await session.attach(old, 'http://localhost:9000');
    old.dispose = () => closing.promise;
    const slow = session.attach(a, 'http://localhost:9001');
    const rejected = assert.rejects(slow, /session changed/i);
    await session.attach(b, 'http://localhost:9002');
    closing.resolve(); await rejected;
    assert.equal(session.snapshot.endpoint, 'http://localhost:9002/mcp');
    assert.equal(session.snapshot.status, 'ready');
    assert.deepEqual(a.calls, []);
});

test('Stop and state bypass an active run, and selection/mutations cannot overwrite its MCP task identity', async () => {
    const run = deferred<ReturnType<typeof state>>(); const wire = fake(name => name === 'run_scenario' ? run.promise : Promise.resolve(state()));
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const executing = session.run('runFromLine', 'C:\\Tests\\sales.feature', 12);
    await new Promise(r => setImmediate(r));
    await assert.rejects(session.select('C:\\Tests\\sales.feature', 14), /busy/i);
    await assert.rejects(session.synchronizeBreakpoints('C:\\Tests\\sales.feature', [14]), /busy/i);
    await session.refreshState();
    assert.equal(session.snapshot.status, 'running', 'an early idle snapshot must not release the run lock');
    await session.stop();
    assert.ok(wire.calls.includes('stop_scenario'));
    assert.equal(session.snapshot.status, 'stopping');
    run.resolve(state()); await executing;
    assert.equal(session.snapshot.status, 'ready');
});

for (const mode of ['runFeature','runFromLine','oneStep'] as const) {
test(`${mode} keeps its run active after a passed step and a failed state poll`, async () => {
    const pending=deferred<ReturnType<typeof state>>();const started=deferred<void>();
    let reply=state();let failPoll=false;
    const tool=mode==='oneStep'?'execute_feature_step':'run_scenario';
    const wire=fake(async name=>{
        if(name===tool){started.resolve();return pending.promise;}
        if(name==='get_vanessa_automation_state'&&failPoll){throw new Error('Polling temporarily unavailable');}
        return reply;
    });
    const session=new VanessaControlSession();await session.attach(wire,'http://localhost:9876');
    const executing=session.run(mode,'C:\\Tests\\sales.feature',12);await started.promise;
    try {
        reply={content:[{type:'text',text:state(true).content[0].text.replace('status: Running','status: Success')}]};
        await session.refreshState();assert.ok(session.snapshot.execution?.steps?.some(step=>step.status==='passed'));
        reply = state(true);
        await session.refreshState();
        assert.equal(session.snapshot.execution?.steps?.some(step => step.lineNumber === 12), false, 're-entering a step clears its old result');
        failPoll=true;await assert.rejects(session.refreshState(),/Could not read Vanessa state/u);
        assert.equal(session.snapshot.status,'unknown');
        assert.equal(session.snapshot.runActive,true,'the first passed step and lost status do not finish the run');
        await session.stop();assert.ok(wire.calls.includes('stop_scenario'));
        assert.equal(session.snapshot.runActive,true,'a Stop acknowledgement alone does not finish the run');
    } finally {failPoll=false;reply=state();pending.resolve(reply);await executing;}
    assert.equal(session.snapshot.runActive,false);await session.detach();
});
}

test('unknown state and remote tool failures never become a successful run; raw server errors are not exposed', async () => {
    let fail = false; const wire = fake(async name => {
        if (fail) { throw new Error('Pwd=secret-business-value'); }
        return name === 'get_vanessa_automation_state' ? { content: [{ type: 'text', text: 'new format' }] } : { isError: true, content: [] };
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    assert.equal(session.snapshot.status, 'unknown');
    await assert.rejects(session.run('oneStep', 'C:\\test.feature', 4));
    assert.notEqual(session.snapshot.status, 'ready');
    fail = true;
    await assert.rejects(session.refreshState(), error => !String(error).includes('secret-business-value'));
    assert.ok(!JSON.stringify(session.snapshot).includes('secret-business-value'));
});

test('external running state blocks local execution and all lines must be positive integers', async () => {
    const session = new VanessaControlSession(); const wire = fake(async () => state(true));
    await session.attach(wire, 'http://localhost:9876');
    const before = wire.calls.length;
    await assert.rejects(session.run('oneStep', 'C:\\test.feature', 4), /busy/i);
    for (const line of [0, -1, 1.5, NaN]) { await assert.rejects(session.select('C:\\test.feature', line)); }
    assert.equal(wire.calls.length, before);
});

test('a failed initial state request clears capabilities and observations after disposing the connection', async () => {
    const wire = fake(async () => { throw new Error('offline'); });
    const session = new VanessaControlSession();
    await assert.rejects(session.attach(wire, 'http://localhost:9876'), /get_vanessa_automation_state, failed/u);
    assert.equal(wire.closes, 1);
    assert.equal(session.snapshot.capabilities, undefined);
    assert.equal(session.snapshot.observed, undefined);
    await assert.rejects(session.refreshState(), /unavailable/i);
});

test('one-step result and progress belong to their generation and do not turn generic acknowledgements into pass', async () => {
    const session = new VanessaControlSession();
    const wire = fake();
    let reply = 'Execution completed';
    wire.callTool = async (name, _args, _signal, progress) => {
        if (name === 'execute_feature_step') {
            progress?.({ completed: 1, total: 2 });
            assert.deepEqual(session.snapshot.execution?.progress, { completed: 1, total: 2 });
            return { content: [{ type: 'text', text: reply }] };
        }
        return state();
    };
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\other.feature', 5);
    assert.equal(session.snapshot.execution?.status, 'unknown');
    reply = 'Шаг в строке фича файла успешно выполнен';
    await session.run('oneStep', 'C:\\other.feature', 5);
    assert.equal(session.snapshot.execution?.status, 'passed');
    await session.detach(); assert.equal(session.snapshot.execution, undefined);
});

test('failed and stopped steps require matching remote file and line, never an unrelated old state', async () => {
    let reply = state();
    const wire = fake(async name => {
        if (name === 'get_vanessa_automation_state') { return reply; }
        reply = state(true); await session.refreshState();
        reply = { content: [{ type: 'text', text: state().content[0].text.replace('status: Running', 'status: Failed') }] };
        return { content: [{ type: 'text', text: 'done' }] };
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    reply = { content: [{ type: 'text', text: state().content[0].text.replace('status: Running', 'status: Failed') }] };
    await session.run('oneStep', 'C:\\other.feature', 12);
    assert.equal(session.snapshot.execution?.status, 'unknown');
    await session.run('oneStep', 'C:\\Tests\\sales.feature', 12);
    assert.equal(session.snapshot.execution?.status, 'failed');
});

test('Stop while preparing a feature cancels locally and the next run starts exactly once', async () => {
    const preparing = deferred<void>();
    const file = 'C:\\Tests\\sales.feature';
    const source = 'Feature: purchases\nScenario: first\n    And Delay 1';
    const session = new VanessaControlSession();
    const resolver = session.useResultSourceResolver(async (_file, _text, signal) => {
        preparing.resolve();
        await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        return undefined;
    });
    const wire = fake(async name => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Editor state\n\n## Open tabs\nQuantity: 1\n\n- **→** ' + file +
            '\n\n## Active document\n- Line: 3\n\n### Contents\n```gherkin\n' + source + '\n```' }] }; }
        if (name === 'run_scenario') { return { content: [{ type: 'text', text: '## Result of script execution: all scripts executed successfully\n\nScript name: first\nScenario execution result: Success' }] }; }
        return state();
    });
    await session.attach(wire, 'http://localhost:9876');
    const running = session.run('runFromLine', file, 3, source);
    await preparing.promise;
    await session.stop();
    await running;
    assert.equal(session.snapshot.execution?.status, 'stopped');
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.snapshot.runActive, false);
    assert.equal(session.failure, undefined);
    assert.equal(wire.calls.includes('stop_scenario'), false);
    assert.equal(wire.calls.includes('run_scenario'), false);
    resolver.dispose();
    await session.run('runFromLine', file, 3, source);
    assert.equal(session.snapshot.execution?.status, 'passed');
    assert.equal(wire.calls.filter(name => name === 'run_scenario').length, 1);
    await session.detach();
});

test('Stop during the initial results read keeps the lock until the read settles and skips execution', async () => {
    const pending = deferred<ReturnType<typeof state>>();
    const started = deferred<void>();
    const wire = fake(async name => {
        if (name === 'get_test_results') { started.resolve(); return pending.promise; }
        return state();
    });
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    const running = session.run('runFromLine', 'C:\\Tests\\sales.feature', 20);
    await started.promise;
    await session.stop();
    assert.equal(session.snapshot.status, 'stopping');
    assert.equal(session.busy, true);
    pending.resolve(state());
    await running;
    assert.equal(session.snapshot.execution?.status, 'stopped');
    assert.equal(session.busy, false);
    assert.ok(!wire.calls.some(name => name === 'run_scenario' || name === 'stop_scenario'));
    await session.detach();
});

test('only an explicit cancellation of the outstanding run plus idle confirms a user stop', async () => {
    for (const kind of ['stopped', 'other error', 'no stop'] as const) {
        const done = deferred<void>(); const started = deferred<void>();
        const wire = fake(async name => {
            if (name === 'run_scenario') {
                started.resolve(); await done.promise;
                return { isError: true, content: [{ type: 'text', text: kind === 'other error' ? 'ACTION_FAILED: Unexpected error'
                    : 'ACTION_FAILED: Выполнение остановлено пользователем. Активное окно: example' }] };
            }
            return state();
        });
        const session = new VanessaControlSession();
        await session.attach(wire, 'http://localhost:9876');
        const running = session.run('runFromLine', 'C:\\Tests\\sales.feature', 12);
        await started.promise;
        if (kind !== 'no stop') { await session.stop(); }
        done.resolve();
        if (kind === 'stopped') {
            await running;
            assert.equal(session.snapshot.execution?.status, 'stopped');
            assert.deepEqual(session.snapshot.execution?.steps, [{ lineNumber: 12, status: 'stopped' }]);
            assert.equal(session.failure, undefined);
        } else { await assert.rejects(running, /ACTION_FAILED/u); }
        assert.equal(session.snapshot.runActive, false);
        await session.detach();
    }
});

for (const variant of ['last step', 'edited library', 'return to caller'] as const) {
test('VA .54 confirms an exported step only from all children of the unchanged library: ' + variant, async () => {
    const file = 'C:\\Tests\\draft.feature';
    const resume = variant === 'return to caller';
    const source = '# language: en\nFeature: Draft\nScenario: Try steps\n    And Delay 0\n    Then "Cash registers" window is opened and ready for input \n' +
        (resume ? '    And Later\n' : '');
    let library = '# language: en\n@ExportScenarios\nFeature: Library\n\n\n\n\n\nScenario: "WindowName" window is opened and ready for input\n\n' +
        '    Then "WindowName" window is opened\n    And Delay "0.3"\n';
    const definitions = createProjectDefinitionView('exports', parseExportScenarios(library, {
        sourceUri: 'file:///KOT/library.feature', workspaceFolderUri: 'file:///KOT', profileId: '', libraryRootUri: 'file:///KOT', sourceLabel: 'Library', defaultLanguage: 'en'
    }).definitions);
    const last = { lineNumber: 12, name: 'And Delay "0.3"', status: 'success' };
    const later = { lineNumber: 6, name: 'And Later', status: 'success' };
    const started = deferred<void>(); const finish = deferred<void>();
    let ran = false; let running = false; let returned = false; let stale = false;
    const json = (data: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: '1.1',
        runId: ran ? 'own' : '', ok: true, isRunning: running, ...data }) }] });
    const wire = fake(async name => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Editor state\n\n## Open tabs\nQuantity: 1\n\n- **→** ' + file +
            '\n\n## Active document\n- Line: 4\n\n### Contents\n```gherkin\n' + source + '\n```' }] }; }
        if (name === 'run_scenario') {
            ran = true;
            if (variant === 'edited library') { library += '\n    And More\n'; }
            if (resume) { running = true; started.resolve(); await finish.promise; running = false; }
            return capturedReply('run-passed.live.ru.md');
        }
        if (name === 'get_vanessa_automation_state') {
            const current = stale ? { name: 'And Delay 0', lineNumber: 4, status: 'running' } : returned ? later : last;
            return json(ran ? { currentFeature: { fullPath: file }, currentStep: { ...current, status: running ? 'running' : current.status } } : {});
        }
        if (name === 'get_test_results') {
            return json(ran ? { featurePath: file, isComplete: !running, status: running ? 'running' : 'success', scenarioName: 'Try steps',
                steps: [{ lineNumber: 4, name: 'And Delay 0', status: 'success' },
                    { lineNumber: 11, name: 'Then "Cash registers" window is opened', status: 'success' }, last,
                    ...(returned && !running ? [later] : [])] } : { ok: false, isComplete: false });
        }
        return { content: [] };
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.52/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession();
    session.useResultSourceResolver(async (_file, text) => prepareVanessaResultSources(text, definitions, async () => library));
    await session.attach(wire, 'http://localhost:9876');
    const run = session.run('runFromLine', file, 4, source);
    if (resume) {
        await started.promise;
        stale = true;
        await session.refreshState();
        assert.equal(session.snapshot.execution?.currentLineNumber, 4);
        const call = session.logExportCall(file, 11, 'Then "Cash registers" window is opened');
        assert.equal(call?.lineNumber, 5);
        session.followRunLog(file, call!.lineNumber!, new Set([4]));
        assert.equal(session.snapshot.execution?.currentLineNumber, 5);
        assert.ok(!session.snapshot.execution?.steps?.length);
        await session.refreshState();
        assert.equal(session.snapshot.execution?.currentLineNumber, 5, 'a late poll cannot repaint the first line');
        assert.deepEqual(session.snapshot.execution?.steps, [{ lineNumber: 4, status: 'passed' }]);
        stale = false;
        returned = true;
        await session.refreshState();
        assert.equal(session.snapshot.execution?.currentLineNumber, 6);
        assert.deepEqual(session.snapshot.execution?.steps, [{ lineNumber: 4, status: 'passed' }, { lineNumber: 5, status: 'passed' }]);
        finish.resolve();
    }
    await run;
    assert.equal(session.snapshot.execution?.status, 'passed');
    assert.equal(session.snapshot.execution?.currentLineNumber, resume ? 6 : 5);
    const expected = resume ? [4, 5, 6] : variant === 'edited library' ? [4] : [4, 5];
    assert.deepEqual(session.snapshot.execution?.steps, expected.map(lineNumber => ({ lineNumber, status: 'passed' })));
    await session.detach();
});
}

for (const variant of ['during wait', 'only after stop', 'foreign run', 'Vanessa button', 'Vanessa cancellation reply'] as const) {
test(`run from line 5 retains only confirmed earlier steps when VA .54 stops on line 7: ${variant}`, async () => {
    const file = 'C:\\Tests\\draft.feature';
    const source = '# language: en\nFeature: Draft\nScenario: Try steps\n    And Delay 0\n    And First\n    And Second\n    And Wait for window\n    And Later\n';
    const started = deferred<void>();
    const cancelled = deferred<void>();
    let phase: 'ready' | 'running' | 'stopped' = 'ready';
    const json = (data: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: '1.1', vaVersion: 'ver 1.2.043.54',
        runId: phase === 'ready' ? '' : 'current', ok: true, isRunning: phase === 'running', ...data }) }] });
    const wire = fake(async (name, _args, signal) => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Editor state\n\n## Open tabs\nQuantity: 1\n\n- **→** ' + file +
            '\n\n## Active document\n- Line: 5\n\n### Contents\n```gherkin\n' + source + '\n```' }] }; }
        if (name === 'run_scenario') {
            phase = 'running'; started.resolve();
            if (variant === 'Vanessa cancellation reply') {
                await cancelled.promise;
                return { isError: true, content: [{ type: 'text', text: 'ACTION_FAILED: Выполнение остановлено пользователем.' }] };
            }
            return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
        }
        if (name === 'stop_scenario') { phase = 'stopped'; }
        if (name === 'get_vanessa_automation_state') {
            return json(phase === 'ready' ? {} : { currentFeature: { fullPath: file },
                currentStep: { lineNumber: 7, status: phase === 'running' ? 'running' : variant === 'Vanessa cancellation reply' ? 'pending' : 'broken' } });
        }
        if (name === 'get_test_results') {
            if (phase === 'ready') { return json({ ok: false, reason: 'no_results', isComplete: false }); }
            return json({ runId: variant === 'foreign run' ? 'other' : 'current', featurePath: file, isComplete: false,
                steps: [{ lineNumber: 4, name: 'And Delay 0', status: 'success' }, { lineNumber: 5, name: 'And First', status: 'success' },
                    { lineNumber: 6, name: 'And Second', status: 'success' },
                    { lineNumber: 7, name: 'And Wait for window', status: phase === 'running' ? 'running' : 'broken' },
                    { lineNumber: 8, name: 'And Different source', status: 'success' }] });
        }
        return { content: [] };
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.52/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    const running = session.run('runFromLine', file, 5, source);
    await started.promise;
    const passed = variant === 'foreign run' ? [] : [{ lineNumber: 5, status: 'passed' }, { lineNumber: 6, status: 'passed' }];
    if (variant === 'Vanessa button' || variant === 'Vanessa cancellation reply') {
        await session.refreshState();
        assert.deepEqual(session.snapshot.execution?.steps ?? [], [], 'no intermediate results before stopping in Vanessa');
    } else if (variant !== 'only after stop') {
        await session.refreshState(); await session.refreshState(); await session.refreshState();
        assert.equal(wire.calls.filter(call => call === 'get_test_results').length, 2, 'one baseline and one read for the waiting step');
        assert.deepEqual(session.snapshot.execution?.steps ?? [], passed);
        assert.equal(session.snapshot.execution?.status, 'running');
    }
    if (variant === 'Vanessa button' || variant === 'Vanessa cancellation reply') {
        phase = 'stopped';
        if (variant === 'Vanessa cancellation reply') { cancelled.resolve(); }
        else { await session.refreshState(); }
        assert.equal(wire.calls.includes('stop_scenario'), false);
    } else {
        await session.stop();
        await session.refreshState();
    }
    await running;
    assert.deepEqual(session.snapshot.execution?.steps, [...passed, { lineNumber: 7, status: 'stopped' }]);
    assert.equal(session.snapshot.execution?.status, 'stopped');
    assert.equal(session.snapshot.runActive, false);
    assert.equal(session.snapshot.execution?.currentLineNumber, 7);
    await session.detach();
});
}

test('confirmed idle Broken after Stop cancels only the pending run request and releases its lock', async () => {
    const session = new VanessaControlSession();
    let reply = state(); let runSignal: AbortSignal | undefined;
    const wire = fake(async (name, _args, signal) => {
        if (name === 'run_scenario') {
            runSignal = signal;
            return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
        }
        return reply;
    });
    await session.attach(wire, 'http://localhost:9876');
    const executing = session.run('runFromLine', 'C:\\Tests\\sales.feature', 12);
    await new Promise(r => setImmediate(r));
    await session.stop();
    assert.equal(runSignal?.aborted, false, 'the Stop acknowledgement alone cannot release execution');
    reply = state(true); await session.refreshState();
    reply = { content: [{ type: 'text', text: state().content[0].text.replace('status: Running', 'status: Broken') }] };
    await session.refreshState();
    assert.equal(runSignal?.aborted, true, 'confirmed remote stop must cancel the otherwise unanswered MCP run');
    await executing;
    assert.equal(session.snapshot.status, 'ready');
    assert.equal(session.snapshot.execution?.status, 'stopped');
    assert.equal(session.snapshot.error, undefined);
    assert.equal(wire.closes, 0, 'state and Stop must keep their shared connection');
    await session.refreshState();
    await session.select('C:\\Tests\\sales.feature', 14);
});

for (const mode of ['runFeature', 'runFromLine'] as const) {
for (const rejection of ['modal dialog', 'syntax preflight']) {
test(`a rejected .47 ${mode} cannot adopt a previous failure with the same runId: ${rejection}`, async () => {
    const file = 'C:\\Tests\\own.feature';
    const message = rejection === 'modal dialog' ? 'ACTION_FAILED: Cannot start while a modal dialog is open.'
        : 'ACTION_FAILED: Обнаружены ошибки проверки синтаксиса файла.\nAnd I wait "Bank receipt * dated *" window closing in 20 seconds\nПеред последним символом * не должно быть пробела.';
    const json = (data: Record<string, unknown>) => ({ content:[{type:'text' as const,text:JSON.stringify({schemaVersion:'1.1',...data})}] });
    const wire = fake(async name => {
        if (name === 'run_scenario') { return { isError: true, content: [{ type: 'text', text: message }] }; }
        if (name === 'get_test_results') { return json({ok:true,isRunning:false,isComplete:true,runId:'previous',status:'failed',featurePath:file,failedStep:{lineNumber:8},steps:[{lineNumber:8,status:'failed'}],error:{message:'Previous failure'}}); }
        if (name === 'get_vanessa_automation_state') { return json({ok:true,isRunning:false,runId:'previous',currentFeature:{fullPath:file},currentStep:{lineNumber:8,status:'failed'}}); }
        return {content:[]};
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.47/tools.live.json','utf8')).tools;
    const session = new VanessaControlSession();await session.attach(wire,'http://localhost:9876');
    await assert.rejects(session.run(mode, file, 8), { message });
    assert.equal(wire.calls.filter(name => name === 'run_scenario').length, 1, 'a rejected launch is never automatically replayed');
    assert.equal(session.snapshot.execution?.status,'unknown');assert.equal(session.failure,undefined);
    assert.equal(session.snapshot.runActive,false);assert.equal(wire.closes,0);
});
}
}

for (const mismatch of ['none', 'fresh', 'unobserved', 'old run', 'other results', 'other feature', 'user stop', 'Vanessa stop'] as const) {
test(`a pending .47 run settles only on its own complete failure: ${mismatch}`, async () => {
    const cancelledByUser = mismatch === 'user stop' || mismatch === 'Vanessa stop';
    const file = 'C:\\Tests\\own.feature';
    const json = (data: Record<string, unknown>) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: '1.1', ...data }) }] });
    let running = false; let started = false; let runId = 'owned'; let resultRunId = 'owned'; let observedFile = file;
    let runSignal: AbortSignal | undefined;
    const beginning = deferred<void>();
    const wire = fake(async (name, _args, signal) => {
        if (name === 'run_scenario') {
            runSignal = signal; started = true; beginning.resolve();
            return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }));
        }
        if (name === 'get_vanessa_automation_state') {
            return json({ ok: true, isRunning: running, runId, currentFeature: { fullPath: observedFile },
                currentStep: { lineNumber: running ? 3 : 8, status: running ? 'running' : 'failed' },
                ...(mismatch === 'none' && !running ? { projectDirectory: 'C:\\Tests', currentScenario: { name: 'Own', index: 0,
                    startedAt: '2026-10-01T09:00:00', finishedAt: '2026-10-01T09:00:01', failedStep: { name: 'And "Report" spreadsheet document is equal to "Reference" by template' } } } : {}) });
        }
        if (name === 'get_test_results') {
            if (!started) { return json({ ok: false, runId: mismatch === 'fresh' ? '' : 'previous', isRunning: false }); }
            return json({ ok: true, runId: resultRunId, isRunning: false, isComplete: true, status: 'failed', featurePath: file,
                failedStep: { lineNumber: 8 }, steps: [{ lineNumber: 8, status: 'failed' }],
                error: { message: cancelledByUser ? 'Выполнение остановлено пользователем.' : 'Hidden control' } });
        }
        return { content: [] };
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.47/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    const executing = session.run('runFeature', file, 1); await beginning.promise;
    if (mismatch === 'old run') { runId = 'previous'; }
    if (mismatch !== 'unobserved') { running = true; await session.refreshState(); }
    if (mismatch === 'other results') { resultRunId = 'foreign'; }
    if (mismatch === 'other feature') { observedFile = 'C:\\Tests\\foreign.feature'; }
    if (mismatch === 'user stop') { await session.stop(); }
    running = false; await session.refreshState();
    const confirmed = mismatch === 'none' || mismatch === 'fresh' || cancelledByUser;
    assert.equal(runSignal?.aborted, confirmed);
    if (!confirmed) {
        assert.equal(session.snapshot.runActive, true, 'unrelated evidence must not release the pending run');
        runId = resultRunId = 'owned'; observedFile = file;
        running = true; await session.refreshState(); running = false; await session.refreshState();
    }
    await executing;
    assert.equal(session.snapshot.execution?.status, cancelledByUser ? 'stopped' : 'failed');
    assert.equal(session.snapshot.execution?.currentLineNumber, 8);
    assert.equal(session.failure?.message, cancelledByUser ? undefined : 'Hidden control');
    assert.equal(session.snapshot.runActive, false);
    assert.equal(session.snapshot.status, 'ready');
    if (mismatch === 'none') {
        const failure = session.failure!;
        const before = wire.calls.length;
        const context = await session.readFailedMxlContext(failure);
        assert.equal(context.projectDirectory, 'C:\\Tests');
        assert.equal(context.scenarioName, 'Own');
        assert.equal(context.stepText, 'And "Report" spreadsheet document is equal to "Reference" by template');
        assert.equal(session.failure, failure, 'reading from the failed run preserves its result');
        assert.ok(!wire.calls.slice(before).some(name => ['select_step', 'execute_feature_step', 'execute_step_from_text', 'run_scenario'].includes(name)));
        observedFile = 'C:\\Tests\\foreign.feature';
        await assert.rejects(session.readFailedMxlContext(failure), /failed Vanessa step has changed/u);
        observedFile = file;
    }
    await session.withTestClientControl(async () => undefined);
    assert.equal(wire.closes, 0, 'the shared MCP connection remains usable');
    await session.detach();
});
}

test('short failures are reconciled against source-bound history, while unrelated history remains unknown', async () => {
    const history = fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/results-failed.live.ru.md', 'utf8');
    let recorded = ''; let iteration = 0;
    const session = new VanessaControlSession();
    const wire = fake(async name => {
        if (name === 'get_vanessa_automation_state') { return state(); }
        if (name === 'get_test_results') { return { content: [{ type: 'text', text: recorded }] }; }
        recorded = history.replace('439 мс', `${439 + iteration++} мс`);
        return { content: [{ type: 'text', text: 'KOT acceptance failure' }] };
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\KOT\\acceptance\\safe.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'failed');
    await session.run('oneStep', 'C:\\KOT\\acceptance\\safe.feature', 5);
    assert.equal(session.snapshot.execution?.status, 'unknown');
    await session.run('oneStep', 'C:\\other.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'unknown');
    assert.ok(!JSON.stringify(session.snapshot).includes('KOT acceptance failure'));
});

test('unchanged history from a previous failure cannot decide the outcome of an unconfirmed new command', async () => {
    const history = fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/results-failed.live.ru.md', 'utf8');
    const session = new VanessaControlSession();
    await session.attach(fake(async name => name === 'get_vanessa_automation_state' ? state()
        : { content: [{ type: 'text', text: name === 'get_test_results' ? history : 'could not start' }] }), 'http://localhost:9876');
    await session.run('oneStep', 'C:\\KOT\\acceptance\\safe.feature', 4);
    assert.equal(session.snapshot.execution?.status, 'unknown');
});

test('only a passed single step may propose the next selection from the matching saved remote editor', async () => {
    let editor = '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: 8';
    const session = new VanessaControlSession();
    const wire = fake(async name => name === 'get_vanessa_automation_state' ? state() : { content: [{ type: 'text', text:
        name === 'get_editor_state' ? editor : name === 'execute_feature_step' ? 'Шаг в строке фича файла успешно выполнен' : '' }] });
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\test.feature', 5);
    assert.equal(session.snapshot.execution?.nextLineNumber, 8, 'control flow comes from Vanessa rather than line + 1');
    editor = editor.replace('C:\\test.feature', 'C:\\other.feature');
    await session.run('oneStep', 'C:\\test.feature', 5);
    assert.equal(session.snapshot.execution?.nextLineNumber, undefined);
    editor = editor.replace('other.feature', 'test.feature *(изменена)*');
    await session.run('oneStep', 'C:\\test.feature', 5);
    assert.equal(session.snapshot.execution?.nextLineNumber, undefined);
});

test('breakpoint commands verify the remote editor and publish confirmed points with attachment-scoped ownership', async () => {
    const session = new VanessaControlSession(); let points = [4];
    const source = '# language: en\nFeature: Safe\nScenario: Safe\n' + '    And Delay 1\n'.repeat(10);
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return state(); }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text:
            '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: 8' + (args.includeContent ? '\n\n### Содержимое\n```gherkin\n' + source + '\n```' : '') }] }; }
        if (name === 'manage_breakpoints' && args.action === 'toggle') {
            const line = Number(args.line); points = points.includes(line) ? points.filter(value => value !== line) : [...points, line];
            return { content: [] };
        }
        return { content: [{ type: 'text', text: `# Точки останова\n\nКоличество: ${points.length}\n${points.map(line => `- ${line}`).join('\n')}` }] };
    });
    await session.attach(wire, 'http://localhost:9876');
    assert.deepEqual(await session.synchronizeBreakpoints('C:\\test.feature'), [4]);
    await session.synchronizeBreakpoints('C:\\test.feature', [4, 8], undefined, source);
    assert.deepEqual(session.snapshot.breakpoints, { filePath: 'C:\\test.feature', lines: [4, 8], ownedLines: [8] });
    assert.deepEqual(session.ownedBreakpointsForSource('C:\\test.feature', source), [8]);
    assert.deepEqual(session.ownedBreakpointsForSource('C:\\test.feature', source + '# changed'), []);
    assert.deepEqual(session.ownedBreakpointsForSource('C:\\other.feature', source), []);
    await session.synchronizeBreakpoints('C:\\test.feature', []);
    assert.deepEqual(session.snapshot.breakpoints?.lines, [4]);
    await session.detach(); assert.equal(session.snapshot.breakpoints, undefined);
    assert.deepEqual(session.ownedBreakpointsForSource('C:\\test.feature', source), []);
});

test('an unconfirmed breakpoint reports the specific failure and preserves the preceding execution', async () => {
    const session = new VanessaControlSession(); let toggles = 0;
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return state(); }
        if (name === 'execute_feature_step') { return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text:
            '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: 8' }] }; }
        if (name === 'manage_breakpoints' && args.action === 'toggle') {
            toggles++; return { content: [{ type: 'text', text: '# Брейкпоинт переключён\n\n- Строка: 8' }] };
        }
        return { content: [{ type: 'text', text: '# Точки останова\n\nТочек останова нет.' }] };
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\test.feature', 8);
    const previous = session.snapshot.execution; const statuses: string[] = [];
    session.onDidChange(snapshot => statuses.push(snapshot.status));
    await assert.rejects(session.synchronizeBreakpoints('C:\\test.feature', [8]), {
        message: 'Vanessa did not confirm the breakpoint change. The MCP list still shows the previous state. Check the breakpoint in Vanessa before retrying.'
    });
    assert.equal(toggles, 1);
    assert.equal(session.snapshot.breakpoints, undefined);
    assert.equal(statuses.includes('unknown'), false);
    assert.deepEqual(session.snapshot.execution, previous);
    assert.equal(session.snapshot.status, 'ready');
    await session.detach();
});

test('an unavailable Monaco editor cannot confirm an empty breakpoint list or allow a toggle', async () => {
    const session = new VanessaControlSession();
    const wire = fake(async name => name === 'get_vanessa_automation_state' ? state() : { content: [{ type: 'text', text:
        name === 'get_editor_state' ? '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: 8'
            : '# Точки останова\n\nТочек останова нет.\n\nРедактор не доступен. Загрузите фичи (`load_features`) для инициализации.' }] });
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.synchronizeBreakpoints('C:\\test.feature', [8]), /Vanessa Editor is not ready/u);
    assert.equal(session.snapshot.breakpoints, undefined);
    assert.equal(wire.calls.filter(name => name === 'manage_breakpoints').length, 1);
});

function singleStepBreakpoints() {
    const session = new VanessaControlSession();
    const source = '# language: en\nFeature: Safe\nScenario: Safe\n' + '    And Delay 1\n'.repeat(10);
    const h = { session, source, points: [4], toggles: [] as number[], current: true,
        activeFile: 'C:\\test.feature', failStep: false, switchLocal: false, switchRemote: false, failRestore: false, executed: false, erasePoints: true };
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return state(); }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text:
            `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${h.activeFile}\n\n## Активный документ\n- Строка: 6` +
            (args.includeContent ? '\n\n### Содержимое\n```gherkin\n' + source + '\n```' : '') }] }; }
        if (name === 'manage_breakpoints') {
            if (args.action === 'toggle') {
                const line = Number(args.line); h.toggles.push(line);
                if (!h.executed || !h.failRestore) { h.points = h.points.includes(line) ? h.points.filter(value => value !== line) : [...h.points, line]; }
            }
            return { content: [{ type: 'text', text: h.points.length ? `# Точки останова\n\nКоличество: ${h.points.length}\n${h.points.map(line => `- ${line}`).join('\n')}` : '# Точки останова\n\nТочек останова нет.' }] };
        }
        if (name === 'execute_feature_step') {
            h.executed = true;
            if (h.erasePoints) { h.points = []; } // .45 reloads the feature as part of this tool.
            if (h.switchLocal) { h.current = false; }
            if (h.switchRemote) { h.activeFile = 'C:\\other.feature'; }
            if (h.failStep) { throw new Error('Step request failed after reload'); }
            return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] };
        }
        return { content: [] };
    });
    return { ...h, wire, data: h };
}

for (const outcome of ['passed', 'request failed', 'local tab changed'] as const) {
test(`F11 restores owned and foreign breakpoints after its internal reload when ${outcome}`, async () => {
    const { session, source, wire, data } = singleStepBreakpoints();
    await session.attach(wire, 'http://localhost:9876');
    await session.synchronizeBreakpoints('C:\\test.feature', [8], undefined, source);
    data.failStep = outcome === 'request failed'; data.switchLocal = outcome === 'local tab changed';
    const run = session.run('oneStep', 'C:\\test.feature', 5, source, () => data.current);
    if (data.failStep) { await assert.rejects(run); } else { await run; }
    assert.deepEqual(data.points, [4, 8], 'the step reload must not erase either owner\'s points');
    assert.deepEqual(session.snapshot.breakpoints, { filePath: 'C:\\test.feature', lines: [4, 8], ownedLines: [8] });
    assert.deepEqual(session.ownedBreakpointsForSource('C:\\test.feature', source), [8]);
    await session.synchronizeBreakpoints('C:\\test.feature', [], undefined, source);
    assert.deepEqual(data.points, [4], 'restored native points must not become KOT-owned');
    await session.detach();
});
}

test('F11 also preserves native Vanessa breakpoints before any KOT breakpoint command', async () => {
    const { session, source, wire, data } = singleStepBreakpoints();
    await session.attach(wire, 'http://localhost:9876');
    await session.run('oneStep', 'C:\\test.feature', 5, source);
    assert.deepEqual(data.points, [4]);
    assert.deepEqual(session.snapshot.breakpoints?.ownedLines, []);
    await session.detach();
});

test('F11 does not toggle points that the runtime kept after the step', async () => {
    const { session, source, wire, data } = singleStepBreakpoints(); data.erasePoints = false;
    await session.attach(wire, 'http://localhost:9876');
    await session.synchronizeBreakpoints('C:\\test.feature', [8], undefined, source);
    await session.run('oneStep', 'C:\\test.feature', 5, source);
    await session.run('oneStep', 'C:\\test.feature', 6, source);
    assert.deepEqual(data.toggles, [8], 'do not remove/re-add points that are already present');
    assert.deepEqual(data.points, [4, 8]);
    await session.detach();
});

for (const reason of ['unconfirmed restoration', 'remote tab changed'] as const) {
test(`F11 clears obsolete local markers when ${reason}`, async () => {
    const { session, source, wire, data } = singleStepBreakpoints();
    await session.attach(wire, 'http://localhost:9876');
    await session.synchronizeBreakpoints('C:\\test.feature', [8], undefined, source);
    data.failRestore = reason === 'unconfirmed restoration'; data.switchRemote = reason === 'remote tab changed';
    await assert.rejects(session.run('oneStep', 'C:\\test.feature', 5, source));
    assert.equal(session.snapshot.breakpoints, undefined, 'do not retain confirmed-looking gutter points after the reload');
    assert.deepEqual(data.points, []);
    if (data.switchRemote) { assert.deepEqual(data.toggles, [8], 'do not restore into a different remote editor'); }
    await session.detach();
});
}

for (const mode of ['runFromLine', 'runFeature'] as const) {
test(`${mode} preserves breakpoints and a partial stop cannot be passed`, async () => {
    const session = new VanessaControlSession(); let points = [10]; let cursor = 12; let reply = state(); let observeRunning = true;
    let continuing = false;
    let source = '# language: en\nFeature: Safe\nScenario: Safe\n' + '    And Delay 1\n'.repeat(14);
    const wire = fake(async (name, args) => {
        if (name === 'get_vanessa_automation_state') { return reply; }
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text:
            `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\Tests\\sales.feature\n\n## Активный документ\n- Строка: ${cursor}` + (args.includeContent ? '\n\n### Содержимое\n```gherkin\n' + source + '\n```' : '') }] }; }
        if (name === 'load_features') { points = []; }
        if (name === 'select_step') { cursor = Number(args.lineNumber); }
        if (name === 'manage_breakpoints') {
            if (args.action === 'toggle') { const line = Number(args.line); points = points.includes(line) ? points.filter(value => value !== line) : [...points, line]; }
            return { content: [{ type: 'text', text: points.length ? `# Точки останова\n\nКоличество: ${points.length}\n${points.map(line => `- ${line}`).join('\n')}` : '# Точки останова\n\nТочек останова нет.' }] };
        }
        if (name === 'run_scenario') {
            assert.equal(args.mode, continuing || mode === 'runFromLine' ? 'fromCurrentStep' : 'all'); assert.deepEqual(points, [10, 14]);
            if (continuing) { return { content: [{ type: 'text', text: '## Результат выполнения сценариев: все сценарии выполнены успешно\n\nИмя сценария: Safe\nРезультат прохождения сценария: Success\n' }] }; }
            if (observeRunning) { reply = state(true); await session.refreshState(); }
            cursor = 14; reply = { content: [{ type: 'text', text: state().content[0].text.replace('lineNumber: 12', 'lineNumber: 14').replace('- status: Running', '') }] };
            return { content: [{ type: 'text', text: '## Результат выполнения сценариев: все сценарии выполнены успешно\n\nИмя сценария: Safe\nИмя сценария: Safe' }] };
        }
        return { content: [] };
    });
    await session.attach(wire, 'http://localhost:9876');
    await session.synchronizeBreakpoints('C:\\Tests\\sales.feature', [10, 14]);
    await session.run(mode, 'C:\\Tests\\sales.feature', mode === 'runFeature' ? 1 : 12, source);
    assert.ok(wire.calls.includes('load_features'));
    assert.equal(session.snapshot.execution?.status, 'stopped');
    assert.equal(session.snapshot.execution?.stopReason, 'breakpoint');
    assert.equal(session.snapshot.execution?.currentLineNumber, 14);
    assert.deepEqual(session.snapshot.breakpoints?.ownedLines, [14]);
    source += '# externally saved in both editors\n';
    await assert.rejects(session.run('resume', 'C:\\Tests\\sales.feature', 14, source), /source.*changed/u);
    source = source.replace('# externally saved in both editors\n', '');
    const reloads = wire.calls.filter(name => name === 'load_features' || name === 'open_feature_file').length;
    continuing = true;
    await session.run('resume', 'C:\\Tests\\sales.feature', 14, source);
    assert.equal(session.snapshot.execution?.status, 'passed');
    assert.equal(wire.calls.filter(name => name === 'load_features' || name === 'open_feature_file').length, reloads, 'continue does not reload the feature or reset runtime context');
    continuing = false;
    observeRunning = false;
    await session.run(mode, 'C:\\Tests\\sales.feature', mode === 'runFeature' ? 1 : 12);
    assert.equal(session.snapshot.execution?.status, 'unknown', 'an old idle point without evidence of this run is not a confirmed new stop');
    await session.synchronizeBreakpoints('C:\\Tests\\sales.feature', []);
    assert.deepEqual(points, [10], 'restored foreign points are still not owned');
});
}

test('form reads refuse missing/ambiguous clients without exposing connections', async () => {
    const session = new VanessaControlSession();
    const liveTools = JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.45/tools.live.json', 'utf8')).tools;
    const wire = fake(async name => {
        if (name === 'manage_test_client_profiles') { return capturedReply('clients.live.ru.md'); }
        return state();
    });
    wire.listTools = async () => liveTools;
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.withFormControl(forms => forms.read()), /one connected test client/iu);
    assert.ok(!JSON.stringify(session.snapshot).includes('Строка подключения'));
    await session.detach();
});

test('command-time reload synchronizes an edited saved feature while retaining foreign breakpoints', async () => {
    const saved = '# language: en\nFeature: Safe\nScenario: Safe\n    And Delay 0\n';
    for (const action of ['oneStep', 'breakpoint'] as const) {
        let remote = saved.replace('Delay 0', 'Delay 1'); let points = [8]; let reloads = 0;
        const wire = fake(async (name, args) => {
            if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n```gherkin\n' + remote + '\n```' }] }; }
            if (name === 'open_feature_file') { remote = saved; reloads++; points = []; return { content: [{ type: 'text', text: 'opened' }] }; }
            if (name === 'manage_breakpoints') {
                if (args.action === 'toggle') { points = points.includes(Number(args.line)) ? points.filter(n => n !== args.line) : [...points, Number(args.line)]; }
                return { content: [{ type: 'text', text: '# Точки останова\n\n' + (points.length ? 'Количество: ' + points.length + '\n' + points.map(n => '- ' + n).join('\n') : 'Точек останова нет.') }] };
            }
            if (name === 'execute_feature_step') { return { content: [{ type: 'text', text: 'Шаг в строке фича файла успешно выполнен' }] }; }
            return state();
        });
        const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
        if (action === 'oneStep') { await session.run('oneStep', 'C:\\test.feature', 4, saved); }
        else { await session.synchronizeBreakpoints('C:\\test.feature', [4], () => true, saved); }
        assert.equal(reloads, 1); assert.ok(points.includes(8));
        assert.deepEqual(session.ownedBreakpointsForSource('C:\\test.feature', saved), action === 'breakpoint' ? [4] : []);
        await session.detach();
    }
});

test('run from a step publishes confirmed completed line results without marking skipped lines', async () => {
    const saved = '# language: en\nFeature: Safe\nScenario: Safe\n    And Delay 99\n    And Delay 0\n    And Delay 1\n';
    let ran = false; let cursor = 5;
    const wire = fake(async (name, args) => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\test.feature\n\n## Активный документ\n- Строка: ' + cursor + '\n\n### Содержимое\n```gherkin\n' + saved + '\n```' }] }; }
        if (name === 'select_step') { cursor = Number(args.lineNumber); }
        if (name === 'run_scenario') { ran = true; cursor = 6; return capturedReply('run-passed.live.ru.md'); }
        if (name === 'get_test_results') { return { content: [{ type: 'text', text: ran ? '# Результаты тестов\n\n- Статус: Success\n\n## Шаги (2)\n1. And Delay 0 → **Success**\n2. And Delay 1 → **Success**' : 'No results' }] }; }
        return state();
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876');
    await session.run('runFromLine', 'C:\\test.feature', 5, saved);
    assert.equal(session.snapshot.execution?.status, 'passed');
    assert.deepEqual((session.snapshot.execution as any).steps, [{ lineNumber: 5, status: 'passed' }, { lineNumber: 6, status: 'passed' }]);
    assert.equal(session.snapshot.status, 'ready'); await session.detach();
});

test('a poll issued before a run cannot add an old passed line to the new run history', async () => {
    let hold = false; let release!: () => void; let entered!: () => void;
    const beginning = new Promise<void>(resolve => { entered = resolve; });
    const fresh = () => ({ content: [{ type: 'text', text: state().content[0].text.replace('lineNumber: 12', 'lineNumber: 4').replace('status: Running', 'status: Failed') }] });
    const wire = fake(async name => {
        if (name === 'get_vanessa_automation_state' && hold) {
            hold = false; entered(); return new Promise(resolve => { release = () => resolve({ content: [{ type: 'text', text: state().content[0].text.replace('status: Running','status: Success') }] }); });
        }
        if (name === 'run_scenario') { setImmediate(release); return { content: [{ type: 'text', text: 'Run failed' }] }; }
        if (name === 'get_test_results') { return { content: [{ type: 'text', text: 'No results' }] }; }
        return fresh();
    });
    const session = new VanessaControlSession(); await session.attach(wire, 'http://localhost:9876'); hold = true;
    const polling = session.refreshState(); await beginning;
    await session.run('runFromLine', 'C:\\Tests\\sales.feature', 4); await polling;
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.ok(!session.snapshot.execution?.steps?.some(step => step.lineNumber === 12)); await session.detach();
});

test('a remote tab switch during stale-source breakpoint capture aborts before reloading any feature', async () => {
    const saved = '# language: en\nFeature: Own\nScenario: Own\nAnd Delay 0\n'; let other = false; let opened = 0;
    const wire = fake(async (name, args) => {
        if (name === 'get_editor_state') { return { content: [{ type: 'text', text: '# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** C:\\' + (other ? 'other' : 'own') + '.feature\n\n## Активный документ\n- Строка: 4\n\n### Содержимое\n```gherkin\n' + saved.replace('Delay 0','Delay 1') + '\n```' }] }; }
        if (name === 'manage_breakpoints' && args.action === 'list') { other = true; return { content: [{ type: 'text', text: '# Точки останова\n\nКоличество: 1\n- 9' }] }; }
        if (name === 'open_feature_file') { opened++; other = false; }
        return state();
    });
    const session = new VanessaControlSession(); await session.attach(wire,'http://localhost:9876');
    await assert.rejects(session.synchronizeBreakpoints('C:\\own.feature',[4],()=>true,saved));
    assert.equal(opened,0); await session.detach();
});

test('runFromLine creates an adjacent copy, maps tracking and exports, and cleans up after a failure', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-adjacent-run-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'large.feature');
    const prefix = Array.from({ length: 15 }, (_, i) => `    And Setup step ${i + 1}`);
    const source = [
        '# language: en',
        '@tree',
        'Feature: Large',
        'Scenario: Main',
        ...prefix,
        '    * Target group',
        '        And Start step',
        '        And Export call',
        '        And Failing step',
        ''
    ].join('\n');
    fs.writeFileSync(file, source);
    fs.mkdirSync(path.join(directory, 'files'));
    fs.writeFileSync(path.join(directory, 'files', 'input.json'), '{}');
    const library = '# language: en\n@ExportScenarios\nFeature: Lib\nScenario: Export call\n    And Library child step\n    And Start step\n';
    const libraryFile = path.join(directory, 'lib.feature');
    const libraryUri = pathToFileURL(libraryFile).toString();
    const rootUri = pathToFileURL(directory).toString();
    const definitions = createProjectDefinitionView('exports', parseExportScenarios(library, {
        sourceUri: libraryUri, workspaceFolderUri: rootUri, profileId: '', libraryRootUri: rootUri, sourceLabel: 'Lib', defaultLanguage: 'en'
    }).definitions);
    const startOriginalLine = 21; // "        And Start step"
    let activeFile = '';
    let activeText = '';
    let cursor = 1;
    let phase: 'ready' | 'running' | 'failed' = 'ready';
    const openedFiles: string[] = [];
    const started = deferred<void>();
    const finish = deferred<void>();
    const json = (data: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify({ schemaVersion: '1.1', vaVersion: 'ver 1.2.043.54',
        runId: phase === 'ready' ? '' : 'trimmed-run', ok: true, isRunning: phase === 'running', ...data }) }] });
    let currentStepPayload: object = {};
    const wire = fake(async (name, args) => {
        if (name === 'open_feature_file') {
            activeFile = String(args.filePath);
            openedFiles.push(activeFile);
            activeText = fs.readFileSync(activeFile, 'utf8');
            return { content: [{ type: 'text', text: 'opened' }] };
        }
        if (name === 'get_editor_state') {
            if (!activeFile) { return { content: [{ type: 'text', text: '# Editor state\n\n## Open tabs\nQuantity: 0' }] }; }
            return { content: [{ type: 'text', text: `# Editor state\n\n## Open tabs\nQuantity: 1\n\n- **→** ${activeFile}\n\n## Active document\n- Line: ${cursor}\n` +
                (args.includeContent ? `\n### Contents\n\`\`\`gherkin\n${activeText}\n\`\`\`` : '') }] };
        }
        if (name === 'select_step') { cursor = Number(args.lineNumber); return { content: [{ type: 'text', text: 'selected' }] }; }
        if (name === 'run_scenario') {
            assert.deepEqual(args, { mode: 'fromCurrentStep' });
            phase = 'running';
            currentStepPayload = { lineNumber: 6, name: 'And Start step', status: 'running', stepFile: activeFile };
            started.resolve();
            await finish.promise;
            phase = 'failed';
            currentStepPayload = { lineNumber: 8, name: 'And Failing step', status: 'failed' };
            return { isError: true, content: [{ type: 'text', text: '## Result of script execution: there were errors\n\nScript name: Main\nScenario execution result: Failed\nНомер строки упавшего шага в feature файле: 8\nError text: Boom' }] };
        }
        if (name === 'get_vanessa_automation_state') {
            return json(phase === 'ready' ? {} : { currentFeature: { fullPath: activeFile }, currentStep: currentStepPayload });
        }
        if (name === 'get_test_results') {
            if (phase === 'ready') { return json({ ok: false, reason: 'no_results', isComplete: false }); }
            return json({
                featurePath: activeFile,
                isComplete: phase === 'failed',
                status: phase === 'failed' ? 'failed' : 'running',
                ...(phase === 'failed' ? { failedStep: { lineNumber: 8, name: 'And Failing step' }, error: { message: 'Boom' } } : {}),
                steps: [
                    { lineNumber: 6, name: 'And Start step', status: 'success', stepFile: activeFile },
                    { lineNumber: 5, name: 'And Library child step', status: 'success', stepFile: libraryFile },
                    { lineNumber: 6, name: 'And Start step', status: 'success', stepFile: libraryFile },
                    ...(phase === 'failed' ? [{ lineNumber: 8, name: 'And Failing step', status: 'failed' }] : [])
                ]
            });
        }
        return { content: [] };
    });
    wire.listTools = async () => JSON.parse(fs.readFileSync('test/fixtures/vanessa-control/1.2.043.52/tools.live.json', 'utf8')).tools;
    const session = new VanessaControlSession();
    session.useResultSourceResolver(async (resolvedFile, text) => {
        assert.equal(resolvedFile, file, 'project definitions resolve against the original feature path');
        assert.ok(!text.includes('Setup step 1'), 'export expansion scans only the trimmed suffix');
        return prepareVanessaResultSources(text, definitions, async () => library);
    });
    await session.attach(wire, 'http://localhost:9876');
    assert.equal(session.willTrimRunFromLine(source, startOriginalLine), true);
    const run = session.run('runFromLine', file, startOriginalLine, source);
    await started.promise;
    assert.equal(openedFiles.length, 1);
    assert.notEqual(openedFiles[0], file, 'Vanessa opens the trimmed temp copy rather than the full feature');
    assert.equal(path.dirname(openedFiles[0]), directory);
    assert.ok(isVanessaRunFeatureCopy(openedFiles[0]));
    assert.equal(fs.readFileSync(path.join(path.dirname(openedFiles[0]), 'files', 'input.json'), 'utf8'), '{}');
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    assert.equal(cursor, 6, 'select_step uses the trimmed line number');
    assert.equal(session.snapshot.execution?.filePath, file);
    assert.equal(session.snapshot.execution?.lineNumber, startOriginalLine);
    assert.deepEqual(session.resolveRunLogLocation(file, activeFile, 6), { featurePath: file, lineNumber: 21 });
    assert.equal(session.resolveRunLogLocation(file, 'C:\\Tests\\other.feature', 6), undefined);
    // A direct step and a library child share the same runtime line and name. A bare log entry is ambiguous.
    assert.equal(session.logExportCall(file, 6, 'And Start step')?.lineNumber, undefined);
    const firstChild = session.logExportCall(file, 5, 'And Library child step', undefined, 21);
    assert.equal(firstChild?.lineNumber, 22);
    const secondChild = session.logExportCall(file, 6, 'And Start step', firstChild?.child);
    assert.equal(secondChild?.lineNumber, 22);
    assert.equal(secondChild?.lastChild, true);

    await session.refreshState();
    assert.equal(session.snapshot.execution?.currentLineNumber, 21);

    currentStepPayload = { lineNumber: 5, name: 'And Library child step', status: 'running', stepFile: libraryFile };
    await session.refreshState();
    assert.equal(session.snapshot.execution?.currentLineNumber, 22, 'export child inside trimmed run maps to original caller line');

    currentStepPayload = { lineNumber: 6, name: 'And Start step', status: 'running', stepFile: libraryFile };
    await session.refreshState();
    assert.equal(session.snapshot.execution?.currentLineNumber, 22, 'explicit library step file disambiguates a shared line and name');

    finish.resolve();
    await run;
    assert.equal(session.snapshot.execution?.status, 'failed');
    assert.equal(session.snapshot.execution?.filePath, file);
    assert.equal(session.snapshot.execution?.currentLineNumber, 23);
    assert.equal(session.failure?.filePath, file);
    assert.equal(session.failure?.lineNumber, 23);
    assert.equal(session.failure?.message, 'Boom');
    assert.deepEqual(session.snapshot.execution?.steps, [
        { lineNumber: 21, status: 'passed' },
        { lineNumber: 22, status: 'passed' },
        { lineNumber: 23, status: 'failed' }
    ]);
    assert.equal(fs.existsSync(activeFile), false, 'a completed run removes only its temporary copy');
    await session.detach();
    assert.equal(fs.readFileSync(file, 'utf8'), source);
});

for (const action of ['resume', 'detach', 'fallback'] as const) {
test(action === 'fallback' ? 'runFromLine preserves original breakpoints when creating an adjacent copy fails' : `trimmed runFromLine preserves breakpoints and the adjacent copy until ${action}`, async t => {
    const fallback = action === 'fallback';
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-adjacent-breakpoint-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'bp-large.feature');
    const prefix = Array.from({ length: 15 }, (_, i) => `    And Before ${i + 1}`);
    const source = ['# language: en', 'Feature: Large', 'Scenario: Main', ...prefix, '    And Start', '    And Stop here', '    And Finish', ''].join('\n');
    fs.writeFileSync(file, source);
    if (fallback) {
        const open = fs.promises.open;
        t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
            if (isVanessaRunFeatureCopy(String(args[0]))) { throw new Error('Permission denied'); }
            return open(...args);
        });
    }
    let activeFile = file;
    let activeText = source;
    let cursor = 1;
    let points: number[] = [];
    const pointsByFile = new Map<string, number[]>();
    let phase: 'ready' | 'running' | 'paused' | 'done' = 'ready';
    let continuing = false;
    const opened: string[] = [];
    const loaded: string[] = [];
    const wire = fake(async (name, args) => {
        if (name === 'open_feature_file') {
            activeFile = String(args.filePath);
            opened.push(activeFile);
            activeText = activeFile === file ? source : fs.readFileSync(activeFile, 'utf8');
            points = pointsByFile.get(activeFile) ?? [];
            return { content: [{ type: 'text', text: 'opened' }] };
        }
        if (name === 'load_features') {
            const target = String(args.path);
            loaded.push(target);
            pointsByFile.set(target, []);
            if (target === activeFile) { points = []; }
            return { content: [{ type: 'text', text: 'loaded' }] };
        }
        if (name === 'get_editor_state') {
            return { content: [{ type: 'text', text: `# Состояние редактора\n\n## Открытые вкладки\nКоличество: 1\n\n- **→** ${activeFile}\n\n## Активный документ\n- Строка: ${cursor}` +
                (args.includeContent ? `\n\n### Содержимое\n\`\`\`gherkin\n${activeText}\n\`\`\`` : '') }] };
        }
        if (name === 'select_step') { cursor = Number(args.lineNumber); return { content: [{ type: 'text', text: 'selected' }] }; }
        if (name === 'manage_breakpoints') {
            if (args.action === 'toggle') {
                const line = Number(args.line);
                points = points.includes(line) ? points.filter(n => n !== line) : [...points, line];
                pointsByFile.set(activeFile, points);
            }
            return { content: [{ type: 'text', text: points.length ? `# Точки останова\n\nКоличество: ${points.length}\n${points.map(n => `- ${n}`).join('\n')}` : '# Точки останова\n\nТочек останова нет.' }] };
        }
        if (name === 'get_vanessa_automation_state') {
            if (phase === 'running') {
                return { content: [{ type: 'text', text: state(true).content[0].text.replace('C:\\Tests\\sales.feature', activeFile).replace('lineNumber: 12', `lineNumber: ${cursor}`) }] };
            }
            if (phase === 'paused') {
                return { content: [{ type: 'text', text: state(false).content[0].text.replace('C:\\Tests\\sales.feature', activeFile).replace('lineNumber: 12', `lineNumber: ${cursor}`).replace('- status: Running', '') }] };
            }
            return { content: [{ type: 'text', text: state(false).content[0].text.replace('C:\\Tests\\sales.feature', activeFile).replace('lineNumber: 12', 'lineNumber: 6') }] };
        }
        if (name === 'run_scenario') {
            assert.deepEqual(args, { mode: 'fromCurrentStep' });
            if (continuing) {
                phase = 'done';
                cursor = 6;
                return { content: [{ type: 'text', text: '## Результат выполнения сценариев: все сценарии выполнены успешно\n\nИмя сценария: Main\nРезультат прохождения сценария: Success\n' }] };
            }
            assert.deepEqual(points, fallback ? [10, 20] : [5], 'breakpoints belong to the feature being run');
            phase = 'running';
            await session.refreshState();
            phase = 'paused';
            cursor = fallback ? 20 : 5;
            return { content: [{ type: 'text', text: '## Результат выполнения сценариев: все сценарии выполнены успешно\n\nИмя сценария: Main\nИмя сценария: Main' }] };
        }
        return { content: [] };
    });
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    // Set one breakpoint before start (line 10) and one after start (line 20).
    await session.synchronizeBreakpoints(file, [10, 20], () => true, source);
    // Switching Vanessa to another tab and probing with openIfAbsent=false must not reopen the full file.
    activeFile = 'C:\\Tests\\unrelated.feature';
    activeText = '# language: en\nFeature: Other\nScenario: Other\n    And Delay 0\n';
    opened.length = 0;
    const probed = await session.synchronizeBreakpoints(file, undefined, () => true, source, false);
    assert.deepEqual(probed, [10, 20]);
    assert.deepEqual(opened, [], 'openIfAbsent=false skips opening the full feature');

    await session.run('runFromLine', file, 19, source);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0] === file, fallback);
    assert.equal(session.snapshot.execution?.status, 'stopped');
    assert.equal(session.snapshot.execution?.stopReason, 'breakpoint');
    assert.equal(session.snapshot.execution?.currentLineNumber, 20);
    assert.deepEqual(session.snapshot.breakpoints?.lines, [10, 20], 'original feature breakpoints remain untouched');
    assert.equal(path.dirname(loaded[0]), directory);
    assert.equal(fs.existsSync(loaded[0]), true, 'the temporary feature must survive a breakpoint');

    if (action === 'resume') {
        const loadCountBeforeResume = loaded.length;
        const openCountBeforeResume = opened.length;
        continuing = true;
        await session.run('resume', file, 20, source);
        assert.equal(session.snapshot.execution?.status, 'passed');
        assert.equal(loaded.length, loadCountBeforeResume);
        assert.equal(opened.length, openCountBeforeResume);
        assert.equal(fs.existsSync(loaded[0]), false);
    }
    await session.detach();
    assert.equal(fs.existsSync(loaded[0]), fallback);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
});
}

for (const local of [false, true]) {
test(local ? 'runFromLine falls back to the original when the adjacent copy cannot be written' : 'runFromLine does not create a local trimmed copy for remote Vanessa endpoints', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-unwritable-adjacent-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'original.feature');
    const source = ['# language: en', 'Feature: Remote', 'Scenario: Main', ...Array.from({ length: 15 }, (_, i) => `    And Step ${i + 1}`), '    And Target', ''].join('\n');
    fs.writeFileSync(file, source);
    const open = fs.promises.open;
    let attemptedCopy = false;
    t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof open>) => {
        if (isVanessaRunFeatureCopy(String(args[0]))) {
            attemptedCopy = true;
            throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
        }
        return open(...args);
    });
    const opened: string[] = [];
    let cursor = 19;
    const wire = fake(async (name, args) => {
        if (name === 'open_feature_file') { opened.push(String(args.filePath)); return { content: [{ type: 'text', text: 'opened' }] }; }
        if (name === 'get_editor_state') {
            return { content: [{ type: 'text', text: `# Editor state\n\n## Open tabs\nQuantity: 1\n\n- **→** ${file}\n\n## Active document\n- Line: ${cursor}\n\n### Contents\n\`\`\`gherkin\n${source}\n\`\`\`` }] };
        }
        if (name === 'select_step') { cursor = Number(args.lineNumber); return { content: [{ type: 'text', text: 'selected' }] }; }
        if (name === 'manage_breakpoints') { return { content: [{ type: 'text', text: '# Точки останова\n\nТочек останова нет.' }] }; }
        if (name === 'run_scenario') { assert.equal(args.filePath, file); return capturedReply('run-passed.live.ru.md'); }
        return state();
    });
    const session = new VanessaControlSession();
    await session.attach(wire, local ? 'http://localhost:9876' : 'http://192.168.1.50:9876', true);
    assert.equal(session.willTrimRunFromLine(source, 19), local);
    await session.run('runFromLine', file, 19, source);
    assert.deepEqual(opened, [file]);
    assert.equal(attemptedCopy, local);
    assert.equal(session.snapshot.execution?.status, 'passed');
    await session.detach();
    assert.deepEqual(fs.readdirSync(directory), ['original.feature']);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
});
}

test('an unconfirmed execution keeps its adjacent feature until the session is detached', async t => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-unconfirmed-adjacent-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, 'original.feature');
    const source = ['# language: en', 'Feature: Large', 'Scenario: Main', ...Array.from({ length: 15 }, (_, i) => `    And Step ${i + 1}`), '    And Target', ''].join('\n');
    fs.writeFileSync(file, source);
    const otherCopy = path.join(directory, '.original.kot-run-12345678-1234-1234-1234-123456789abc.feature');
    fs.writeFileSync(otherCopy, source);
    let activeFile = file;
    let cursor = 1;
    let dispatched = false;
    const wire = fake(async (name, args) => {
        if (name === 'open_feature_file') { activeFile = String(args.filePath); return { content: [{ type: 'text', text: 'opened' }] }; }
        if (name === 'get_editor_state') {
            const contents = fs.readFileSync(activeFile, 'utf8');
            return { content: [{ type: 'text', text: `# Editor state\n\n## Open tabs\nQuantity: 1\n\n- **→** ${activeFile}\n\n## Active document\n- Line: ${cursor}\n\n### Contents\n\`\`\`gherkin\n${contents}\n\`\`\`` }] };
        }
        if (name === 'select_step') { cursor = Number(args.lineNumber); return { content: [{ type: 'text', text: 'selected' }] }; }
        if (name === 'run_scenario') { dispatched = true; throw new Error('Lost response'); }
        return state();
    });
    const session = new VanessaControlSession();
    await session.attach(wire, 'http://localhost:9876');
    await assert.rejects(session.run('runFromLine', file, 19, source), /not confirmed/u);
    assert.equal(dispatched, true);
    assert.notEqual(activeFile, otherCopy);
    assert.ok(isVanessaRunFeatureCopy(activeFile));
    assert.equal(fs.existsSync(activeFile), true);
    await session.detach();
    assert.equal(fs.existsSync(activeFile), false);
    assert.equal(fs.readFileSync(file, 'utf8'), source);
    assert.equal(fs.readFileSync(otherCopy, 'utf8'), source);
});
