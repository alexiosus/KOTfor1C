import { nativeInteraction } from './helpers/kotInteraction';
import * as vanessaRunFeatureCopy from '../src/vanessaRunFeatureCopy';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { localFileUri } from './helpers/filePaths';
import { compiledScenarioResourcesFromFeaturePath } from '../src/scenarioFilesModel';
import * as standaloneFeatureLaunch from '../src/standaloneFeatureLaunch';
import * as vanessaLaunchJson from '../src/vanessaLaunchJson';
import * as vanessaRunLog from '../src/vanessaRunLog';
import { observedExportCall, type VanessaResultStepSource } from '../src/vanessaControlStepResults';
import * as oneCInfobaseConnection from '../src/oneCInfobaseConnection';
import * as fileTailReader from '../src/fileTailReader';

function loadProvider(visibleTextEditors: unknown[] = []): { prototype: object } {
    const ts = require(path.join(process.cwd(), 'node_modules', 'typescript')) as typeof import('typescript');
    const source = fs.readFileSync(path.join(process.cwd(), 'src', 'phaseSwitcher.ts'), 'utf8');
    const compiled = ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText;
    const moduleObject = { exports: {} as Record<string, unknown> };
    vm.runInNewContext(compiled, {
        module: moduleObject,
        exports: moduleObject.exports,
        require: (specifier: string) => {
            if (specifier === './kotInteraction') { return nativeInteraction; }
            if (specifier === './vanessaRunFeatureCopy') { return vanessaRunFeatureCopy; }
            if (specifier === 'vscode') {
                return {
                    EventEmitter: class {},
                    window: { visibleTextEditors },
                    workspace: { getWorkspaceFolder: () => undefined, workspaceFolders: [] },
                    Uri: { parse: (uri: string) => ({ scheme: 'file', fsPath: fileURLToPath(uri), toString: () => uri }) }
                };
            }
            if (specifier === 'fs') { return fs; }
            if (specifier === 'path') { return path; }
            if (specifier === 'os') { return os; }
            if (specifier === 'node:crypto') { return require('node:crypto'); }
            if (specifier === './deferredLoader') {
                return { createDeferredLoader: (factory: () => Promise<unknown>) => factory };
            }
            if (specifier === './scenarioFilesModel') {
                return { compiledScenarioResourcesFromFeaturePath };
            }
            if (specifier === './standaloneFeatureLaunch') { return standaloneFeatureLaunch; }
            if (specifier === './vanessaLaunchJson') { return vanessaLaunchJson; }
            if (specifier === './vanessaRunLog') { return vanessaRunLog; }
            if (specifier === './oneCInfobaseConnection') { return oneCInfobaseConnection; }
            if (specifier === './fileTailReader') { return fileTailReader; }
            return {};
        },
        Buffer, console, process, setImmediate, setInterval, setTimeout, clearInterval, clearTimeout
    });
    return moduleObject.exports.PhaseSwitcherProvider as { prototype: object };
}

function providerWithFeatures(visibleTextEditors: unknown[] = []): Record<string, any> {
    const provider = Object.create(loadProvider(visibleTextEditors).prototype) as Record<string, any>;
    provider._scenarioBuildArtifacts = new Map();
    provider._standaloneFeatureArtifacts = new Map([
        [localFileUri("/tests/one/login.feature"), {
            scenarioKey: localFileUri("/tests/one/login.feature"), scenarioName: 'login', featurePath: path.resolve("/tests/one/login.feature")
        }],
        [localFileUri("/tests/two/login.feature"), {
            scenarioKey: localFileUri("/tests/two/login.feature"), scenarioName: 'login', featurePath: path.resolve("/tests/two/login.feature")
        }]
    ]);
    provider._scenarioExecutionStates = new Map();
    provider._scenarioLastLaunchContexts = new Map();
    provider._standaloneFeatureRuntimeJsonPaths = new Set();
    provider._staleBuiltScenarioNames = new Set();
    provider.getScenarioCatalog = () => null;
    return provider;
}

test('standalone feature runtime resolves URI identity without main scenarios and distinguishes equal filenames', () => {
    const provider = providerWithFeatures();
    assert.equal(provider.resolveRuntimeKeyForScenario('login', localFileUri("/tests/two/login.feature")), localFileUri("/tests/two/login.feature"));
    assert.equal(provider.getScenarioBuildArtifact('login', localFileUri("/tests/one/login.feature"))?.featurePath, path.resolve("/tests/one/login.feature"));
    assert.equal(provider.getScenarioBuildArtifact('login', localFileUri("/tests/two/login.feature"))?.featurePath, path.resolve("/tests/two/login.feature"));
    assert.equal(provider.getScenarioBuildArtifact('login'), undefined);
});

test('standalone action callbacks navigate and run the canonical feature independently of main scenario names', async () => {
    const provider = providerWithFeatures();
    const id = localFileUri("/tests/two/login.feature");
    provider._standaloneFeatureService = { find: (key: string) => key === id ? { id, name: 'login' } : undefined };
    const calls: unknown[][] = [];
    provider.runStandaloneFeature = async (...args: unknown[]) => { calls.push(['run', ...args]); };
    provider.openRunScenarioLog = async (...args: unknown[]) => { calls.push(['log', ...args]); };
    provider.openLiveRunLog = async (...args: unknown[]) => { calls.push(['watch', ...args]); };
    provider.openScenarioRunStepInFeature = async (...args: unknown[]) => { calls.push(['step', ...args]); };
    assert.equal(typeof provider.getStandaloneFeatureControllerOptions, 'function');
    const actions = provider.getStandaloneFeatureControllerOptions();
    await actions.run(id);
    await actions.openLog(id);
    await actions.watchLog(id);
    await actions.openRunStep(id);
    await actions.openRunStep(localFileUri("/tests/missing.feature"));
    assert.deepEqual(calls, [
        ['run', id], ['log', 'login', id], ['watch', 'login', id], ['step', 'login', id]
    ]);
});

test('standalone run status is published even with an empty main scenario catalog', () => {
    const provider = providerWithFeatures();
    provider._externalTrackedRunsByScenario = new Map();
    provider.getScenarioDisplayedRunState = (key: string) => ({
        status: key.includes('/two/') ? 'failed' : 'passed', source: 'internal', updatedAt: 100
    });
    provider.getTrackedRunCountForScenario = () => 0;
    provider.isScenarioRunInProgress = () => false;
    provider.getScenarioProgress = () => undefined;
    const state = provider.buildRunArtifactsState();
    assert.equal(state[localFileUri("/tests/one/login.feature")]?.runStatus, 'passed');
    assert.equal(state[localFileUri("/tests/two/login.feature")]?.runStatus, 'failed');
});

test('pruning removed main artifacts preserves independent feature execution state', () => {
    const provider = providerWithFeatures();
    provider._scenarioBuildArtifacts.set(localFileUri("/tests/removed/scen.yaml"), { scenarioName: 'removed' });
    provider._scenarioExecutionStates.set(localFileUri("/tests/one/login.feature"), { scenarioName: 'login', status: 'passed' });
    provider._scenarioExecutionStates.set(localFileUri("/tests/removed/scen.yaml"), { scenarioName: 'removed', status: 'passed' });
    provider.stopAllFeatureStepTrackers = () => undefined;
    provider.stopAllTrackedRunLogWatchers = () => undefined;
    provider.disposeAllLiveRunLogWatchers = () => undefined;
    provider.clearFailedFeatureStepHighlight = () => undefined;
    provider.stopFeatureStepTracker = () => undefined;
    provider.clearTrackedRunLogWatchersForScenario = () => undefined;
    provider.pruneScenarioBuildArtifactsByCache();
    assert.equal(provider._scenarioExecutionStates.get(localFileUri("/tests/one/login.feature"))?.status, 'passed');
    assert.equal(provider._scenarioExecutionStates.has(localFileUri("/tests/removed/scen.yaml")), false);
});

test('feature catalog refresh preserves launch copies and run state for an unchanged feature', () => {
    const provider = providerWithFeatures();
    const id = localFileUri("/tests/one/login.feature");
    provider._standaloneFeatureArtifacts.get(id).jsonPath = path.resolve("/tests/one/login.json");
    provider._standaloneFeatureArtifacts.get(id).combinedJsonPath = '/runtime/login_123.json';
    provider._scenarioExecutionStates.set(id, { scenarioName: 'login', status: 'passed' });
    provider.clearFailedFeatureStepHighlight = () => undefined;
    provider.stopFeatureStepTracker = () => undefined;
    provider.clearTrackedRunLogWatchersForScenario = () => undefined;
    provider.stopLiveRunLogWatcher = () => undefined;
    assert.equal(typeof provider.syncStandaloneFeatureArtifacts, 'function');
    provider.syncStandaloneFeatureArtifacts({
        features: [{ id, uri: id, name: 'login', title: 'Log in', jsonPath: path.resolve("/tests/one/login.json") }], groups: [], revision: 1
    });
    assert.equal(provider.getScenarioBuildArtifact('login', id)?.combinedJsonPath, '/runtime/login_123.json');
    assert.equal(provider._scenarioExecutionStates.get(id)?.status, 'passed');
    assert.equal(provider._standaloneFeatureArtifacts.has(localFileUri("/tests/two/login.feature")), false);
});

test('English Vanessa logs and statuses use distinct runtime copies without editing authored JSON', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-launch-'));
    try {
        const provider = providerWithFeatures();
        provider.resolveVanessaRuntimeDirectory = () => path.join(root, 'runtime');
        const original = '\uFEFF' + JSON.stringify({
            featurepath: path.resolve("/tests"), FeaturesToRun: ['other.feature'],
            logtotext: true, textlogname: 'original.log', createlogs: true, logpath: 'original.status',
            GlobalVars: { featurepath: 'business value', textlogname: 'business log', logpath: 'business path' },
            Custom: { LogFile: 'custom data' }
        });
        const sourceJson = path.join(root, 'launch.json');
        fs.writeFileSync(sourceJson, original);
        const artifact = (id: string) => ({
            scenarioKey: id, scenarioName: 'login', sourceUri: { fsPath: fileURLToPath(id) },
            featurePath: fileURLToPath(id), jsonPath: sourceJson
        });
        const one = await provider.prepareStandaloneFeatureLaunchJson(artifact(localFileUri("/tests/one/login.feature")));
        const two = await provider.prepareStandaloneFeatureLaunchJson(artifact(localFileUri("/tests/two/login.feature")));
        const oneJson = JSON.parse(fs.readFileSync(one, 'utf8'));
        const twoJson = JSON.parse(fs.readFileSync(two, 'utf8'));
        assert.equal(fs.readFileSync(sourceJson, 'utf8'), original);
        assert.equal(oneJson.featurepath, path.resolve("/tests/one/login.feature"));
        assert.equal(twoJson.featurepath, path.resolve("/tests/two/login.feature"));
        assert.notEqual(oneJson.textlogname, twoJson.textlogname);
        assert.notEqual(oneJson.logpath, twoJson.logpath);
        assert.equal(oneJson.GlobalVars.featurepath, 'business value');
        assert.equal(oneJson.GlobalVars.textlogname, 'business log');
        assert.equal(oneJson.GlobalVars.logpath, 'business path');
        assert.equal(oneJson.Custom.LogFile, 'custom data');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('selected infobase reaches TestClient when independent launch JSON has no connection settings', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-infobase-'));
    try {
        const provider = providerWithFeatures();
        const id = localFileUri("/tests/one/login.feature");
        const jsonPath = path.join(root, 'launch.json');
        const authored = JSON.stringify({ featurepath: path.resolve("/tests/one/login.feature"), Custom: { value: 7 } });
        fs.writeFileSync(jsonPath, authored);
        provider.t = (value: string) => value;
        provider.promptVanessaInfobasePreparationPlan = async () => ({ targetInfobasePath: '/bases/selected' });
        provider.prepareTargetInfobaseForVanessa = async () => undefined;
        provider.saveScenarioCustomInfobasePath = async () => undefined;
        provider.getRunOutputChannel = () => ({});
        const launch = await provider.prepareVanessaLaunchContext(id, 'login', jsonPath, '/bases/startup', root, '/1c');
        assert.equal(launch.jsonWasPatched, true);
        const runtime = JSON.parse(fs.readFileSync(launch.vaParamsJsonPath, 'utf8'));
        assert.equal(provider.collectVanessaInfobaseCandidates(runtime)[0].extractedPath, '/bases/selected');
        assert.equal(runtime.Custom.value, 7);
        assert.equal(fs.readFileSync(jsonPath, 'utf8'), authored);
        fs.rmSync(launch.vaParamsJsonPath, { force: true });
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('compiled exclusions use only associated artifacts and update during the build lifecycle', async () => {
    const provider = providerWithFeatures();
    let excluded: readonly string[] | undefined;
    provider._standaloneFeatureService = { setCompiledFeaturePaths: (paths: readonly string[]) => { excluded = paths; } };
    provider.clearCompiledScenarioExecutionStates = () => undefined;
    await provider.updateScenarioBuildArtifacts([{ fsPath: path.resolve("/tests/authored.feature") }], { fsPath: path.resolve("/tests") });
    assert.ok(excluded);
    assert.equal(excluded.length, 0);
});

test('auto-detected feature logs retain standalone URI identity even without a YAML catalog', () => {
    const provider = providerWithFeatures();
    const id = localFileUri("/tests/one/login.feature");
    provider.parseTrackingSessionFromLogFile = () => ({
        session: { sessionKey: id, featurePath: path.resolve("/tests/one/login.feature") },
        scenarioFromLog: 'Successful authentication', featurePathFromLog: path.resolve("/tests/one/login.feature")
    });
    const result = provider.resolveScenarioForAutoDetectedVanessaLog('/runtime/login.log');
    assert.equal(result.scenarioKey, id);
    assert.equal(result.expectedScenarioName, undefined);
});

test('standalone progress follows scenarios whose titles differ from the feature filename', () => {
    const provider = providerWithFeatures();
    const id = localFileUri("/tests/one/login.feature");
    const tracker = {
        scenarioKey: id, scenarioName: 'login', currentScenarioNameFromLog: 'Successful authentication',
        featurePathFromLog: path.resolve("/tests/one/login.feature"), currentFeaturePathFromLog: path.resolve("/tests/one/login.feature"),
        featureLineVisitCounts: new Map()
    };
    provider.resolveReadableFeaturePathForTracking = () => path.resolve("/tests/one/login.feature");
    provider.isRunLogStepCompatibleWithFeature = () => true;
    provider.areFeaturePathsEquivalentForTracking = (left: string, right: string) => left === right;
    provider.isTrackedRunSelectedForScenario = () => false;
    let line = 0;
    provider.recordRunningFeatureStep = (_id: string, _name: string, _path: string, nextLine: number) => { line = nextLine; };
    provider.applyFeatureStepSyncLogLine(tracker, 'FeatureLineNumber: 17');
    assert.equal(line, 17);
});

test('MCP log progress covers all compiled scenarios and rejects a different feature in the shared session log', () => {
    const provider = providerWithFeatures(); const id = 'compiled-main';
    provider._standaloneFeatureArtifacts.clear(); provider._mcpFeatureRuns = new Set([id]);
    const tracker = { scenarioKey: id, scenarioName: 'Main', currentScenarioNameFromLog: 'Main Parameters=1',
        featurePathFromLog: path.resolve("/tests/own.feature"), currentFeaturePathFromLog: path.resolve("/tests/own.feature"), featureLineVisitCounts: new Map() };
    provider.resolveReadableFeaturePathForTracking = () => path.resolve("/tests/own.feature");
    provider.isRunLogStepCompatibleWithFeature = () => true;
    provider.areFeaturePathsEquivalentForTracking = (left: string, right: string) => left === right;
    provider.isTrackedRunSelectedForScenario = () => false;
    const lines: number[] = [];
    provider.recordRunningFeatureStep = (_id: string, _name: string, _path: string, line: number) => lines.push(line);
    provider.applyFeatureStepSyncLogLine(tracker, 'FeatureLineNumber: 17');
    tracker.currentScenarioNameFromLog = 'Main Parameters=2';
    provider.applyFeatureStepSyncLogLine(tracker, 'FeatureLineNumber: 42');
    tracker.currentFeaturePathFromLog = path.resolve("/tests/unrelated.feature");
    provider.applyFeatureStepSyncLogLine(tracker, 'FeatureLineNumber: 99');
    assert.deepEqual(lines, [17, 42]);
});

test('MCP session log tracking owns progress instead of activating the external log watcher', () => {
    const provider = providerWithFeatures();
    provider._mcpFeatureRuns = new Set(['main']);
    provider._liveFeatureStepTrackers = new Map([['main', { runLogPath: '/runtime/session.log' }]]);
    provider.getRunLogTrackingKey = (file: string) => file;
    assert.equal(provider.isInternalRunningStateUsingRunLog('/runtime/session.log'), true);
    assert.equal(provider.isInternalRunningStateUsingRunLog('/runtime/other.log'), false);
    provider._mcpFeatureRuns.clear();
    assert.equal(provider.isInternalRunningStateUsingRunLog('/runtime/session.log'), false);
});

test('standalone failure highlights the failed scenario even when a later scenario passes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-failure-'));
    try {
        const provider = providerWithFeatures();
        const id = localFileUri("/tests/one/login.feature");
        const logPath = path.join(root, 'run.log');
        fs.writeFileSync(logPath, [
            'Feature: /tests/one/login.feature', 'Scenario: Declined login',
            '(8). Step: Then login succeeds', 'Step (Then login succeeds) failed',
            'Authentication failed', 'ErrorFileJson: /tmp/failure.json',
            'Scenario: Existing session', '(15). Step: Then session opens', 'PASSED: 1', 'FAILED: 1'
        ].join('\n'));
        provider._liveFeatureStepTrackers = new Map();
        provider._runningFeatureStepHighlights = new Map([[id, { featurePath: path.resolve("/tests/one/login.feature"), featureLineNumber: 15 }]]);
        provider.getFeatureProgressInfo = () => undefined;
        let highlight: any[] | undefined;
        provider.setFailedFeatureStepHighlight = (...args: any[]) => { highlight = args; };
        provider.captureFailedStepHighlight(id, 'login', logPath);
        assert.ok(highlight);
        assert.equal(highlight[3], 8);
        assert.equal(highlight[4].failureSummary, 'Step (Then login succeeds) failed');
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('selected infobase preserves business connection strings in independent JSON', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-connection-'));
    try {
        const provider = providerWithFeatures();
        const jsonPath = path.join(root, 'launch.json');
        fs.writeFileSync(jsonPath, JSON.stringify({
            GlobalVars: { ReportingConnection: 'File="/reporting";' },
            TestClient: { datatestclients: [{ PathToInfobase: 'File="/test";' }] }
        }));
        provider.t = (value: string) => value;
        let defaultBase = '';
        provider.promptVanessaInfobasePreparationPlan = async (_id: string, _name: string, _root: string, initial: string) => {
            defaultBase = initial;
            return { targetInfobasePath: '/selected' };
        };
        provider.prepareTargetInfobaseForVanessa = async () => undefined;
        provider.saveScenarioCustomInfobasePath = async () => undefined;
        provider.getRunOutputChannel = () => ({});
        const launch = await provider.prepareVanessaLaunchContext(localFileUri("/tests/one/login.feature"), 'login', jsonPath, '/startup', root, '/1c');
        assert.equal(defaultBase, '/test');
        const runtime = JSON.parse(fs.readFileSync(launch.vaParamsJsonPath, 'utf8'));
        assert.equal(runtime.GlobalVars.ReportingConnection, 'File="/reporting";');
        assert.equal(runtime.TestClient.datatestclients[0].PathToInfobase, 'File="/selected";');
        fs.rmSync(launch.vaParamsJsonPath, { force: true });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('live compiled Production log follows identical exports and leaves skipped calls unpainted', () => {
    const id = '004_Production';
    const file = path.resolve('/tests/004_Production.feature');
    const uri = 'file:///TechnicalSteps.feature';
    const first = 'Then "Bill of materials (create)" window is opened';
    const second = 'And Delay "0.3"';
    const steps = [94, 365, 636].flatMap(line => [
        { lineNumber: line - 1, text: 'And Create' },
        { lineNumber: line, origin: { uri, lineNumber: 11 }, text: first },
        { lineNumber: line, origin: { uri, lineNumber: 12 }, text: second },
        { lineNumber: line + 1, text: 'And Input' }
    ]);
    const provider = providerWithFeatures();
    Object.assign(provider, { _mcpFeatureRuns: new Set([id]), _runningFeatureStepHighlights: new Map(),
        resolveReadableFeaturePathForTracking: () => file, isTrackedRunSelectedForScenario: () => false,
        isRunLogStepCompatibleWithFeature: (_file: string, line: number, entry: string) =>
            vanessaRunLog.isRunLogStepCompatibleWithFeatureLine(entry, steps.find(s => !s.origin && s.lineNumber === line)?.text ?? '') });
    const tracker = { scenarioKey: id, scenarioName: id, featureLineVisitCounts: new Map(), returnedExports: new Set<number>(),
        session: { logExportCall: (_file: string, line: number, name: string, child?: VanessaResultStepSource, prior?: number) =>
            observedExportCall(steps, 1, line, { name }, child, prior) } };
    const step = (line: number, name: string) => provider.applyFeatureStepSyncLogLine(tracker, '(' + line + '). Шаг: ' + name);
    for (const line of [94, 636]) {
        step(line - 1, 'And Create');
        step(11, first);
        assert.equal(provider._runningFeatureStepHighlights.get(id).featureLineNumber, line);
        step(12, second);
        assert.equal(tracker.returnedExports.has(line), false);
        step(line + 1, 'And Input');
        assert.equal(tracker.returnedExports.has(line), true);
    }
    assert.deepEqual([...tracker.returnedExports], [94, 636]);
    step(364, 'And Create');
    step(11, first);
    step(366, 'And Input');
    assert.equal(tracker.returnedExports.has(365), false, 'missing second child');
    step(364, 'And Create');
    step(11, first);
    step(12, second);
    provider.applyFeatureStepSyncLogLine(tracker, 'Step (And Delay "0.3") failed');
    step(366, 'And Input');
    assert.equal(tracker.returnedExports.has(365), false, 'failed call');
});

test('MCP stop retains completed lines through manager idle and editor cleanup, excluding the interrupted visit', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-stop-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'test.feature');
    const id = localFileUri(file);
    const log = path.join(root, 'steps.log');
    const provider = providerWithFeatures([{ document: { uri: { scheme: 'file', fsPath: file, toString: () => file },
        lineCount: 22000, lineAt: (index: number) => ({ range: index + 1 }) } }]);
    let painted = new Map<number, string>();
    Object.assign(provider, {
        _scenarioBuildArtifacts: new Map([[id, { scenarioKey: id, scenarioName: 'test', featurePath: file }]]),
        _liveFeatureStepTrackers: new Map(), _mcpFeatureRuns: new Set(), _activeTrackedRunKeyByScenario: new Map(),
        _externalTrackedRunsByScenario: new Map(), _runningFeatureStepHighlights: new Map(), _failedFeatureStepHighlights: new Map(),
        _runningFeatureStepRevealGuardByEditorUri: new Map(), _lastAutoFollowLineByEditorUri: new Map(),
        getLiveRunLogRefreshIntervalMs: () => 60000, resolveReadableFeaturePathForTracking: () => file,
        resolveRuntimeKeyForScenario: () => id, isRunLogStepCompatibleWithFeature: () => true,
        t: (text: string) => text, stopLiveRunLogWatcher() {}, updateRunningStepAction() {}, sendRunArtifactsStateToWebview() {},
        setRunningFeatureStepAutoFollowEnabled() {},
        _featureExecutionHighlighter: { renderMany(_editor: unknown, items: { range: number; status: string }[]) {
            painted = new Map(items.map(item => [item.range, item.status]));
        } }
    });
    t.after(() => provider.stopFeatureStepTracker(id));
    const session = { snapshot: { generation: 1 }, onDidChange: () => ({ dispose() {} }),
        logExportCall() {}, followRunLog() {} };
    for (const editor of [false, true]) {
        fs.writeFileSync(log, '');
        if (!editor) { provider.setSingleScenarioExecutionState('test', 'running', undefined, undefined, id); }
        const finish = editor ? provider.trackVanessaPartialRun(file, session, log) : provider.trackVanessaFeatureRun(file, log, session);
        assert.equal(painted.size, 0, 'a fresh run clears the previous history');
        await provider.pollFeatureStepTracker(id);
        fs.appendFileSync(log, '(21828). Шаг: И первый\n(21829). Шаг: И ожидание\n');
        await provider.pollFeatureStepTracker(id);
        assert.equal(painted.get(21828), 'passed');
        assert.equal(painted.get(21829), 'running');
        fs.appendFileSync(log, '(21834). Шаг: И далее\n(21835). Шаг: И ожидание\n' +
            (editor ? '(21829). Шаг: И ожидание\n' : ''));
        const activePoll = provider.pollFeatureStepTracker(id);
        await finish(false);
        await activePoll;
        if (!editor) { provider.setSingleScenarioExecutionState('test', 'idle', undefined, undefined, id); }
        provider.applyRunningFeatureStepDecorations();
        assert.deepEqual([...painted.keys()], editor ? [21828, 21834, 21835] : [21828, 21829, 21834]);
        assert.ok([...painted.values()].every(status => status === 'passed'));
        assert.equal(provider._liveFeatureStepTrackers.size, 0);
        assert.equal(provider._mcpFeatureRuns.size, 0);
        assert.equal(provider._scenarioExecutionStates.has(id), false);
    }
});

test('live MCP log tracks two export calls with the same delay and never paints library coordinates', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-export-log-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const id = 'draft'; const file = path.join(root, 'draft.feature'); const log = path.join(root, 'run.log');
    const provider = providerWithFeatures([{ document: { uri: { scheme: 'file', fsPath: file, toString: () => file },
        lineCount: 12, lineAt: (index: number) => ({ range: index + 1 }) } }]);
    let painted = new Map<number, string>();
    const uri = 'file:///TechnicalSteps.feature';
    const expanded = ['Sales slips', 'Cash registers'].flatMap((title, index) => [
        { lineNumber: index ? 10 : 7, origin: { uri, lineNumber: 11 }, text: 'Then "' + title + '" window is opened' },
        { lineNumber: index ? 10 : 7, origin: { uri, lineNumber: 12 }, text: 'And Delay "0.3"' }
    ]);
    const positions: number[] = [];
    let unchanged = true;
    const session = {
        logExportCall: (_file: string, line: number, name: string, previous?: VanessaResultStepSource) =>
            observedExportCall(expanded, 4, line, { name }, previous),
        logExportSourcesCurrent: async () => unchanged,
        followRunLog: (_file: string, line: number) => positions.push(line)
    };
    const tracker = { runLogPath: log, scenarioKey: id, scenarioName: 'draft', session,
        lastLength: 0, startOffset: 0, pendingTail: '', isPolling: false, featureLineVisitCounts: new Map() };
    Object.assign(provider, { _liveFeatureStepTrackers: new Map([[id, tracker]]), _mcpFeatureRuns: new Set([id]),
        _runningFeatureStepHighlights: new Map(), resolveReadableFeaturePathForTracking: () => file,
        isTrackedRunSelectedForScenario: () => false, updateRunningStepAction() {}, sendRunArtifactsStateToWebview() {},
        _failedFeatureStepHighlights: new Map(), _lastAutoFollowLineByEditorUri: new Map(),
        _featureExecutionHighlighter: { renderMany(_editor: unknown, items: { range: number; status: string }[]) {
            painted = new Map(items.map(item => [item.range, item.status]));
        } },
        isRunLogStepCompatibleWithFeature: (_file: string, line: number, entry: string) => line <= 10 ||
            vanessaRunLog.isRunLogStepCompatibleWithFeatureLine(entry, '') });
    fs.writeFileSync(log, '(4). Шаг: And Delay 0\n(5). Шаг: And Sales\n(6). Шаг: And Sales slips\n(11). Шаг: Then "Sales slips" window is opened\n');
    await provider.pollFeatureStepTracker(id);
    const highlight = provider._runningFeatureStepHighlights.get(id);
    assert.equal(highlight.featureLineNumber, 7);
    assert.equal(painted.get(7), 'running');
    assert.deepEqual([...highlight.completedFeatureLineNumbers], [4, 5, 6]);
    fs.appendFileSync(log, '(12). Шаг: And Delay "0.3"\n');
    await provider.pollFeatureStepTracker(id);
    assert.equal(painted.get(7), 'running');
    assert.equal(highlight.iteration, 1);
    fs.appendFileSync(log, '(8). Шаг: And Wait\n');
    await provider.pollFeatureStepTracker(id);
    assert.equal(painted.get(7), 'passed');
    assert.equal(painted.get(8), 'running');
    fs.appendFileSync(log, '(9). Шаг: And Choice\n(11). Шаг: Then "Cash registers" window is opened\n(12). Шаг: And Delay "0.3"\n');
    await provider.pollFeatureStepTracker(id);
    assert.equal(painted.get(7), 'passed');
    assert.equal(painted.get(10), 'running');
    assert.deepEqual(positions, [7, 8, 10]);
    provider.finalizeRunningFeatureStepHighlight(id);
    assert.equal(painted.has(7), false, 'after the run the result layer owns export statuses');
    assert.deepEqual([...highlight.completedFeatureLineNumbers], [4, 5, 6, 8, 9], 'only result rows can confirm exported calls');
    for (const variant of ['incomplete', 'failed', 'changed']) {
        unchanged = variant !== 'changed';
        fs.appendFileSync(log, '(11). Шаг: Then "Sales slips" window is opened\n' +
            (variant === 'incomplete' ? '' : '(12). Шаг: And Delay "0.3"\n') +
            (variant === 'failed' ? 'Step (And Delay "0.3") failed\n' : '') + '(8). Шаг: And Wait\n');
        await provider.pollFeatureStepTracker(id);
        assert.equal(painted.has(7), false, variant);
    }
    // A failure can arrive in a separate chunk from the diagnostic library coordinates.
    unchanged = true;
    fs.appendFileSync(log, '(11). Шаг: Then "Sales slips" window is opened\n' +
        'Шаг (Then "Sales slips" window is opened) не выполнен. Строка дерева №7\nТехнические данные:\n');
    await provider.pollFeatureStepTracker(id);
    assert.equal(positions.at(-1), 7);
    const count = positions.length;
    fs.appendFileSync(log, '        ИмяСценария: Library\n        НомерСтрокиФичи: 11\n        ПолныйПутьКФиче: /TechnicalSteps.feature\n');
    await provider.pollFeatureStepTracker(id);
    assert.equal(positions.length, count, 'failure details must not move the active line away from the failed call');
    assert.equal(painted.has(11), false);
    assert.equal(painted.has(7), true);
    fs.appendFileSync(log, 'ErrorFileJson: error.json\n(8). Шаг: And Wait\n');
    await provider.pollFeatureStepTracker(id);
    assert.equal(positions.at(-1), 8);
    assert.equal(painted.has(7), false, 'the failed visit cannot turn green');
});

test('a tracked log backlog paints the latest step once and preserves visits and completion', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-backlog-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const provider = providerWithFeatures();
    const id = localFileUri('/tests/one/login.feature');
    const logPath = path.join(root, 'run.log');
    fs.writeFileSync(logPath, [8, 9, 10, 9].map(line => `(${line}). Step: And login\n`).join(''));
    const tracker = { runLogPath: logPath, runLogKey: logPath, scenarioKey: id, scenarioName: 'login',
        lastLength: 0, startOffset: 0, pendingTail: '', status: 'running', isPolling: false, featureLineVisitCounts: new Map() };
    provider.getTrackedRunsMapForScenario = () => new Map([[logPath, tracker]]);
    provider.getActiveTrackedRunForScenario = () => tracker;
    provider.resolveReadableFeaturePathForTracking = () => '/tests/one/login.feature';
    provider.isRunLogStepCompatibleWithFeature = () => true;
    provider._runningFeatureStepHighlights = new Map();
    provider.clearFailedFeatureStepHighlight = () => undefined;
    provider.stopTrackedRunLogWatcherPolling = () => undefined;
    const paints: number[] = [];
    provider.applyRunningFeatureStepDecorations = () => paints.push(provider._runningFeatureStepHighlights.get(id).featureLineNumber);
    let posts = 0;
    provider.sendRunArtifactsStateToWebview = () => posts++;
    await provider.pollTrackedRunLogWatcher(id, logPath);
    assert.deepEqual(paints, [9]);
    assert.equal(posts, 1);
    const highlight = provider._runningFeatureStepHighlights.get(id);
    assert.equal(highlight.iteration, 2);
    assert.deepEqual([...highlight.completedFeatureLineNumbers], [8, 9, 10]);
    fs.appendFileSync(logPath, 'FAILED: 0\n');
    await provider.pollTrackedRunLogWatcher(id, logPath);
    assert.equal(tracker.status, 'passed');
    assert.deepEqual(paints, [9, 0]);
});

test('tracked standalone runs retain the failed coordinate when later scenarios pass', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-feature-tracked-'));
    try {
        const provider = providerWithFeatures();
        const id = localFileUri("/tests/one/login.feature");
        const logPath = path.join(root, 'run.log');
        fs.writeFileSync(logPath, [
            'Feature: /tests/one/login.feature', 'Scenario: Declined login',
            '(8). Step: Then login succeeds', 'Step (Then login succeeds) failed', 'ErrorFileJson: /tmp/failure.json',
            'Scenario: Existing session', '(15). Step: Then session opens', 'PASSED: 1', 'FAILED: 1', ''
        ].join('\n'));
        const tracker = {
            runLogPath: logPath, runLogKey: logPath, scenarioKey: id, scenarioName: 'login',
            lastLength: 0, startOffset: 0, pendingTail: '', status: 'running', isPolling: false,
            featureLineVisitCounts: new Map(), latestFeatureLineNumber: 15
        };
        provider.getTrackedRunsMapForScenario = () => new Map([[logPath, tracker]]);
        provider.getFeatureProgressInfo = () => undefined;
        provider.applyTrackedRunStepSyncLogLine = () => undefined;
        provider.getActiveTrackedRunForScenario = () => undefined;
        provider.stopTrackedRunLogWatcherPolling = () => undefined;
        provider.sendRunArtifactsStateToWebview = () => undefined;
        await provider.pollTrackedRunLogWatcher(id, logPath);
        assert.equal(tracker.status, 'failed');
        assert.equal(tracker.latestFeatureLineNumber, 8);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
