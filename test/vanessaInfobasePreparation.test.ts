import { nativeInteraction } from './helpers/kotInteraction';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import vm from 'node:vm';
import * as infobaseConnection from '../src/oneCInfobaseConnection';
import * as vanessaVersion from '../src/vanessaVersion';
import * as etalonBases from '../src/etalonBases';
import * as launchJson from '../src/vanessaLaunchJson';

function preparationFixture(t: TestContext, selections: string[]) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kot-vanessa-preparation-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const targetPath = path.join(directory, 'infobase');
    const newTargetPath = path.join(directory, 'new-infobase');
    fs.mkdirSync(targetPath);
    const dataFile = path.join(targetPath, '1Cv8.1CD');
    fs.writeFileSync(dataFile, 'existing data');
    fs.writeFileSync(path.join(directory, 'etalon.dt'), 'fixture');
    const ts = require(path.join(process.cwd(), 'node_modules', 'typescript')) as typeof import('typescript');
    const module = { exports: {} as any };
    const source = fs.readFileSync(path.join(process.cwd(), 'src/phaseSwitcher.ts'), 'utf8');
    const remainingSelections = [...selections];
    const vscode = {
        EventEmitter: class {},
        workspace: { getConfiguration: () => ({ get: () => directory }) },
        window: {
            showOpenDialog: async () => [{ fsPath: path.join(directory, 'replacement.dt') }],
            showWarningMessage: async () => undefined,
            showQuickPick: async (items: Array<{ source?: string; actionKey?: string }>) => {
                const expected = remainingSelections.shift();
                const selected = items.find(item => (item.source ?? item.actionKey) === expected);
                assert.ok(selected, `Unexpected preparation prompt while selecting ${expected}`);
                return selected;
            },
            showErrorMessage: (message: string) => assert.fail(message)
        }
    };
    vm.runInNewContext(ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
    }).outputText, {
        module, exports: module.exports, Buffer, console, process, setTimeout, clearTimeout, setInterval, clearInterval,
        require: (name: string) => {
            if (name === './infobaseMode') { return { launcherEnabled: () => true }; }
            if (name === './kotInteraction') { return nativeInteraction; }
            if (name === 'vscode') { return vscode; }
            if (['fs', 'path', 'os'].includes(name)) { return require(name); }
            if (name === './oneCInfobaseConnection') { return infobaseConnection; }
            if (name === './etalonBases') { return etalonBases; }
            if (name === './vanessaLaunchJson') { return launchJson; }
            if (name === './vanessaVersion') { return vanessaVersion; }
            if (name === './deferredLoader') { return { createDeferredLoader: (factory: unknown) => factory }; }
            if (name === './infobasePicker.js') { return { resolveLauncherInfobaseNameByPath: async () => 'Fixture' }; }
            return {};
        }
    });
    const provider = Object.create(module.exports.PhaseSwitcherProvider.prototype) as any;
    provider.t = (message: string) => message;
    provider.getScenarioCustomInfobasePath = async () => undefined;
    const model = path.join(directory, 'model.yaml');
    fs.writeFileSync(model, etalonBases.stringifyEtalonBasesYaml([
        { name: 'Etalon', databaseId: 'sales-id', dtFilePath: 'etalon.dt', userProfiles: [] }
    ]));
    provider.resolveModelDbSettingsFilePathForLaunch = async () => model;
    provider.promptNewVanessaInfobasePath = async () => ({ targetInfobasePath: newTargetPath, launcherRegistrationName: 'Fixture' });
    return { provider, directory, targetPath, newTargetPath, dataFile, remainingSelections };
}

test('keeping the selected infobase offers configuration update without a DT restore or recreation', async t => {
    const f = preparationFixture(t, ['json', 'keep', 'sourceDirectory']);
    const plan = await f.provider.promptVanessaInfobasePreparationPlan('scenario', 'Scenario', f.directory, f.targetPath, 'sales-id');
    assert.equal(plan.targetInfobasePath, f.targetPath);
    assert.equal(plan.createNewInfobase, false);
    assert.equal(plan.recreateExistingInfobase, undefined);
    assert.equal(plan.restoreDtPath, undefined);
    assert.equal(plan.updateConfiguration.kind, 'sourceDirectory');
    assert.equal(plan.updateConfiguration.sourcePath, f.directory);
    assert.equal(f.remainingSelections.length, 0);
    assert.equal(fs.readFileSync(f.dataFile, 'utf8'), 'existing data');
});

test('recreating the selected infobase still offers the etalon DT restore', async t => {
    const f = preparationFixture(t, ['json', 'reset', 'restoreEtalon', 'skip']);
    const plan = await f.provider.promptVanessaInfobasePreparationPlan('scenario', 'Scenario', f.directory, f.targetPath, 'sales-id');
    assert.equal(plan.createNewInfobase, false);
    assert.equal(plan.recreateExistingInfobase, true);
    assert.equal(plan.restoreDtPath, path.join(f.directory, 'etalon.dt'));
    assert.equal(plan.updateConfiguration, undefined);
    assert.equal(f.remainingSelections.length, 0);
    assert.equal(fs.readFileSync(f.dataFile, 'utf8'), 'existing data');
});

test('creating a new infobase still offers the etalon DT restore', async t => {
    const f = preparationFixture(t, ['create', 'restoreEtalon', 'skip']);
    const plan = await f.provider.promptVanessaInfobasePreparationPlan('scenario', 'Scenario', f.directory, '', 'sales-id');
    assert.equal(plan.targetInfobasePath, f.newTargetPath);
    assert.equal(plan.createNewInfobase, true);
    assert.equal(plan.recreateExistingInfobase, undefined);
    assert.equal(plan.restoreDtPath, path.join(f.directory, 'etalon.dt'));
    assert.equal(plan.updateConfiguration, undefined);
    assert.equal(f.remainingSelections.length, 0);
    assert.equal(fs.existsSync(f.newTargetPath), false);
});

test('full SPPR preparation uses the built database ID and checks DT before any reset', async t => {
    const f = preparationFixture(t, ['json', 'reset', 'restoreEtalon', 'skip']);
    const confirm = f.provider.confirmVanessaInfobasePreparation.bind(f.provider);
    f.provider.confirmVanessaInfobasePreparation = async (plan: any) => {
        assert.equal(plan.restoreDtPath, path.join(f.directory, 'etalon.dt'));
        fs.unlinkSync(plan.restoreDtPath);
        return confirm(plan, f.directory, f.directory);
    };
    const launch = path.join(f.directory, 'test.json');
    fs.writeFileSync(launch, '\uFEFF' + JSON.stringify({ БазаID: 'sales-id', ПутьКИнфобазе: 'File="' + f.targetPath + '";' }));
    await assert.rejects(f.provider.prepareVanessaLaunchContext('scenario', 'Scenario', launch, f.directory, f.directory, 'designer', true),
        /preparation source not found/u);
    assert.equal(f.remainingSelections.length, 0);
    assert.equal(fs.readFileSync(f.dataFile, 'utf8'), 'existing data');
});

test('an unavailable etalon offers a replacement and cancelling the final reset keeps the existing base', async t => {
    const f = preparationFixture(t, ['json', 'reset', 'restoreAnother', 'skip']);
    fs.unlinkSync(path.join(f.directory, 'etalon.dt'));
    const replacement = path.join(f.directory, 'replacement.dt');
    fs.writeFileSync(replacement, 'fixture');
    const plan = await f.provider.promptVanessaInfobasePreparationPlan('scenario', 'Scenario', f.directory, f.targetPath, 'sales-id');
    assert.equal(plan.restoreDtPath, replacement);
    assert.equal(await f.provider.confirmVanessaInfobasePreparation(plan, f.directory, f.directory), false);
    assert.equal(fs.readFileSync(f.dataFile, 'utf8'), 'existing data');
});

test('MCP preparation passes the selected database to SPPR clients only in a launch copy', async t => {
    const f = preparationFixture(t, ['create', 'restoreEtalon', 'sourceDirectory']);
    const launch = path.join(f.directory, 'test.json');
    const business = 'File="other";';
    const original = JSON.stringify({ БазаID: 'sales-id', GlobalVars: { ReportingConnection: business },
        ПутьКИнфобазе: 'File="' + f.targetPath + '";',
        КлиентыТестирования: [{ Имя: 'Demo', ПутьКИнфобазе: 'File="' + f.targetPath + '";' }, { PathToInfobase: f.targetPath }] });
    fs.writeFileSync(launch, original);
    let prepared = false;
    f.provider.prepareTargetInfobaseForVanessa = async (plan: any) => {
        assert.equal(plan.createNewInfobase, true);
        assert.equal(plan.restoreDtPath, path.join(f.directory, 'etalon.dt'));
        assert.equal(plan.updateConfiguration.kind, 'sourceDirectory');
        prepared = true;
    };
    f.provider.saveScenarioCustomInfobasePath = async () => undefined;
    f.provider.getRunOutputChannel = () => ({});
    const result = await f.provider.prepareVanessaLaunchContext('scenario', 'Scenario', launch, f.directory, f.directory, 'designer', true);
    assert.ok(prepared);
    assert.notEqual(result.vaParamsJsonPath, launch);
    t.after(() => fs.rmSync(result.vaParamsJsonPath, { force: true }));
    const runtime = JSON.parse(fs.readFileSync(result.vaParamsJsonPath, 'utf8'));
    assert.equal(runtime.ПутьКИнфобазе, 'File="' + f.newTargetPath + '";');
    assert.equal(runtime.КлиентыТестирования[0].ПутьКИнфобазе, runtime.ПутьКИнфобазе);
    assert.equal(runtime.КлиентыТестирования[1].PathToInfobase, f.newTargetPath);
    assert.equal(runtime.GlobalVars.ReportingConnection, business);
    assert.equal(fs.readFileSync(launch, 'utf8'), original);
});

test('the connected wizard defers preparation and a fallback manager reuses the chosen base without another reset', async t => {
    const f = preparationFixture(t, ['json', 'keep', 'skip']);
    const json = JSON.stringify({ ПутьКИнфобазе: 'File="' + f.targetPath + '";',
        КлиентыТестирования: [{ Имя: 'Demo', ПутьКИнфобазе: 'File="' + f.newTargetPath + '";' }] });
    const saved: string[] = [];
    f.provider.prepareTargetInfobaseForVanessa = async () => assert.fail('Do not recreate an already prepared base');
    f.provider.saveScenarioCustomInfobasePath = async (_key: string, target: string) => saved.push(target);
    const plan = await f.provider.planConnectedInfobase({ scenarioKey: 'own', scenarioName: 'Own' }, f.directory, json, () => true);
    assert.equal(plan.target, f.targetPath);
    assert.equal(plan.changesDatabase, false);
    assert.equal(await plan.confirm(), true);
    assert.deepEqual(saved, []);
    await plan.prepare();
    assert.deepEqual(saved, [f.targetPath]);
    const launch = path.join(f.directory, 'test.json');
    fs.writeFileSync(launch, json);
    const result = await f.provider.prepareVanessaLaunchContext('own', 'Own', launch, f.directory, f.directory, 'designer', true, () => true, plan.target);
    assert.notEqual(result.vaParamsJsonPath, launch);
    t.after(() => fs.rmSync(result.vaParamsJsonPath, { force: true }));
    const runtime = JSON.parse(fs.readFileSync(result.vaParamsJsonPath, 'utf8'));
    assert.equal(runtime.КлиентыТестирования[0].ПутьКИнфобазе, runtime.ПутьКИнфобазе);
    assert.equal(fs.readFileSync(launch, 'utf8'), json);
});
