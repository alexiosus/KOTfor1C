import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseVanessaParameterSources } from '../src/vanessaParameterParser';
import { applyAdditionalVanessaParameters, getVanessaParameterAliases } from '../src/vanessaLaunchJson';
import { createVanessaParameterFieldDefinitions, loadVanessaParameterCatalogSnapshot, type VanessaParameterCatalogOptions } from '../src/vanessaParameterCatalog';
import { VANESSA_PARAMETER_CATALOG, VANESSA_PARAMETER_CATALOG_VERSION } from '../src/vanessaParameterCatalog.generated';

test('catalog parser extracts root and nested settings, aliases and literal defaults without executing BSL', () => {
    const object = `Функция СтруктураОбщихНастроек() Экспорт
Настройки = Новый Структура;
Настройки.Вставить("Enabled", Истина);
Группа = Новый Структура;
Группа.Вставить("Пауза", 10);
Группа.Вставить("Текст", "a""b");
Группа.Вставить("Массив", Новый Массив);
Группа.Вставить("NoDefault");
Настройки.Вставить("Выполнение", Группа);
// Настройки.Вставить("Commented", Ложь);
Возврат Настройки;
КонецФункции
Настройки.Вставить("Unrelated", Ложь);`;
    const form = `Функция ТаблицаИменаКлючейОбщихНастроек()
ТаблицаИменНоваяСтрока("Выполнение", "Execution", ТаблицаИмен, НижнийРегистр);
ТаблицаИменНоваяСтрока("Пауза", "Delay", ТаблицаИмен, НижнийРегистр);
КонецФункции`;
    const values = parseVanessaParameterSources(object, form);
    assert.equal(values.find(row => row.key === 'Enabled')?.value, 'true');
    assert.equal(values.find(row => row.key === 'Enabled')?.valueKind, 'boolean');
    assert.deepEqual(values.find(row => row.key === 'Выполнение.Пауза')?.aliases, ['Execution.Delay']);
    assert.equal(values.find(row => row.key === 'Выполнение.Пауза')?.value, '10');
    assert.equal(values.find(row => row.key === 'Выполнение.Пауза')?.valueKind, 'number');
    assert.equal(values.find(row => row.key === 'Выполнение.Текст')?.value, 'a"b');
    assert.equal(values.find(row => row.key === 'Выполнение.Текст')?.valueKind, 'string');
    assert.equal(values.find(row => row.key === 'Выполнение.Массив')?.value, '[]');
    assert.equal(values.find(row => row.key === 'Выполнение.Массив')?.valueKind, 'array');
    assert.equal(values.find(row => row.key === 'Выполнение')?.valueKind, 'object');
    assert.equal(values.find(row => row.key === 'Выполнение.NoDefault')?.value, '');
    assert.equal(values.find(row => row.key === 'Выполнение.NoDefault')?.valueKind, 'unknown');
    assert.equal(values.some(row => /Commented|Unrelated/u.test(row.key)), false);
});

test('generated alias catalog recognizes helper setting and respects an explicit false in launch JSON', () => {
    assert.ok(getVanessaParameterAliases('ShowHelperOnFirstLaunch').includes('ПоказыватьПомощникПриПервомЗапуске'));
    const result = applyAdditionalVanessaParameters({ useaddin: false }, [
        { key: 'ИспользоватьКомпонентуVanessaExt', value: 'true', overrideExisting: false }
    ]);
    assert.deepEqual(result.value, { useaddin: false });
});

test('source aliases and older launch aliases form one connected identity', () => {
    assert.ok(getVanessaParameterAliases('vanessarun').includes('ExecuteScenarios'));
    const result = applyAdditionalVanessaParameters({ ExecuteScenarios: false }, [
        { key: 'vanessarun', value: 'true', overrideExisting: true }
    ]);
    assert.deepEqual(result.value, { ExecuteScenarios: true });
});

test('field metadata covers stored aliases, nested values and primitive kinds without inferring from user values', () => {
    const definitions = createVanessaParameterFieldDefinitions(VANESSA_PARAMETER_CATALOG);
    assert.equal(definitions.find(item => item.keys.includes('ShowHelperOnFirstLaunch'))?.valueKind, 'boolean');
    assert.equal(definitions.find(item => item.keys.includes('vanessarun'))?.valueKind, 'boolean');
    assert.equal(definitions.find(item => item.keys.includes('КаталогФич'))?.valueKind, 'string');
    assert.equal(definitions.find(item => item.keys.includes('КлиентТестирования.ДанныеКлиентовТестирования'))?.valueKind, 'array');
    assert.equal(definitions.find(item => item.keys.includes('ОтчетAllure'))?.valueKind, 'object');
});

test('the .52 catalog preserves complex values, settings aliases and the new timeout', () => {
    assert.equal(VANESSA_PARAMETER_CATALOG_VERSION, '1.2.043.52');
    const lookup = (alias: string) => VANESSA_PARAMETER_CATALOG.find(row => row.aliases.includes(alias));
    assert.equal(lookup('RunningScripts.MaximumExecutionTimeAction')?.value, '600');
    assert.equal(lookup('scriptcommentmarker')?.value, '//');
    assert.equal(lookup('RunningScripts.treatnbspandspaceasequal')?.valueKind, 'boolean');
    assert.equal(lookup('maskedvars')?.valueKind, 'array');
    assert.equal(lookup('MCPTools')?.valueKind, 'array');
    assert.equal(lookup('CollectCodeCoverageData')?.value, 'false');
    const launch = applyAdditionalVanessaParameters({}, [
        { key: 'MCPTools', value: '[{"Name":"check_syntax","Enabled":true}]', valueKind: 'array', overrideExisting: true },
        { key: 'RunningScripts.treatnbspandspaceasequal', value: 'false', valueKind: 'boolean', overrideExisting: true }
    ]);
    assert.deepEqual(launch.value, { MCPTools: [{ Name: 'check_syntax', Enabled: true }], RunningScripts: { treatnbspandspaceasequal: false } });
});

test('local Vanessa sources determine version and compatibility; changing the source is reflected without a stale catalog', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-va-version-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const source = path.join(root, 'VanessaAutomation');
    await fs.mkdir(path.join(source, 'Ext'), { recursive: true });
    await fs.mkdir(path.join(source, 'Forms/УправляемаяФорма/Ext/Form'), { recursive: true });
    const objectFile = path.join(source, 'Ext/ObjectModule.bsl');
    const object = (version: string, includeHelper: boolean) => `Функция СтруктураОбщихНастроек() Экспорт
Настройки = Новый Структура;
Настройки.Вставить("ИспользоватьКомпонентуVanessaExt", Ложь);
${includeHelper ? 'Настройки.Вставить("ПоказыватьПомощникПриПервомЗапуске", Истина);' : ''}
Возврат Настройки;
КонецФункции
Функция ПолучитьВерсиюОбработки() Экспорт
Версия = "${version}";
КонецФункции`;
    await fs.writeFile(objectFile, object('1.2.001', false));
    await fs.writeFile(path.join(source, 'Forms/УправляемаяФорма/Ext/Form/Module.bsl'), 'Функция ИменаКлючейОбщихНастроек()\nТаблицаИменНоваяСтрока("ИспользоватьКомпонентуVanessaExt", "useaddin", ТаблицаИмен, НижнийРегистр);\nКонецФункции');
    const old = await loadVanessaParameterCatalogSnapshot(root);
    assert.equal(old.authoritative, true); assert.equal(old.version, '1.2.001');
    const fields = createVanessaParameterFieldDefinitions(old.definitions, old.authoritative);
    assert.equal(fields.find(field => field.keys.includes('useaddin'))?.availability, 'supported');
    assert.equal(fields.find(field => field.keys.includes('ShowHelperOnFirstLaunch'))?.availability, 'unsupported');
    assert.equal(fields.some(field => field.keys.includes('MyCustomParameter')), false);
    await fs.writeFile(objectFile, object('1.2.043', true));
    const updated = await loadVanessaParameterCatalogSnapshot(root);
    assert.equal(updated.version, '1.2.043');
    assert.equal(createVanessaParameterFieldDefinitions(updated.definitions, updated.authoritative).find(field => field.keys.includes('ShowHelperOnFirstLaunch'))?.availability, 'supported');
    const binaryOnly = await loadVanessaParameterCatalogSnapshot(path.join(root, 'no-sources'));
    assert.equal(binaryOnly.authoritative, false);
    assert.equal(createVanessaParameterFieldDefinitions(binaryOnly.definitions, false).find(field => field.keys.includes('ShowHelperOnFirstLaunch'))?.availability, 'unverified');
});

test('release distributions use their local parameter documentation when BSL modules are absent', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-va-docs-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    await fs.mkdir(path.join(root, 'docs/JsonParams'), { recursive: true });
    await fs.writeFile(path.join(root, 'docs/Changelog.md'), '# History\n## 1.2.043.45\n');
    const docsFile = path.join(root, 'docs/JsonParams/JsonParamsRU.md');
    await fs.writeFile(docsFile, `# Parameters
      * **ИспользоватьКомпонентуVanessaExt {useaddin}**:
         Description from this installed release.
      * **НовыйПараметр {NewSetting}**:
         A parameter absent from the bundled catalog.
`);
    const snapshot = await loadVanessaParameterCatalogSnapshot(path.join(root, 'vanessa-automation.epf'));
    assert.equal(snapshot.authoritative, false, 'documentation is not proof of binary compatibility');
    assert.equal(snapshot.source, 'documentation');
    assert.equal(snapshot.version, '1.2.043.45');
    const addin = snapshot.definitions.find(row => row.key === 'ИспользоватьКомпонентуVanessaExt');
    assert.equal(addin?.description, 'Description from this installed release.');
    assert.equal(addin?.valueKind, 'boolean');
    assert.equal(addin?.value, '', 'older release documentation does not inherit current defaults');
    assert.deepEqual(addin?.aliases, ['useaddin']);
    assert.equal(snapshot.definitions.find(row => row.key === 'НовыйПараметр')?.valueKind, 'unknown');
    assert.equal(snapshot.definitions.some(row => row.key === 'ПоказыватьПомощникПриПервомЗапуске'), false, 'picker follows the selected release docs');
    const storedHelper = createVanessaParameterFieldDefinitions(snapshot.definitions, snapshot.authoritative).find(row => row.keys.includes('ShowHelperOnFirstLaunch'));
    assert.equal(storedHelper?.valueKind, 'boolean', 'existing rows retain built-in type hints even when not documented in the release');
    assert.equal(storedHelper?.availability, 'unverified', 'absence from release docs does not prove lack of support');
    if (process.platform !== 'win32') {
        const foreignPath = `C:\\shared\\${path.basename(root)}\\vanessa-automation.epf`;
        const mapped = await loadVanessaParameterCatalogSnapshot(foreignPath, root);
        assert.equal(mapped.source, 'documentation', 'Windows build paths inside the shared workspace resolve on the current host');
    }
    await fs.writeFile(docsFile, '* **ДругойПараметр {OtherSetting}**:\n  Changed release.\n');
    const changed = await loadVanessaParameterCatalogSnapshot(root);
    assert.equal(changed.definitions.some(row => row.key === 'НовыйПараметр'), false);
    assert.equal(changed.definitions[0].key, 'ДругойПараметр');
});

test('parameter name options contain equivalent spellings without exposing unrelated leaf keys', () => {
    const fields = createVanessaParameterFieldDefinitions(VANESSA_PARAMETER_CATALOG);
    assert.deepEqual(fields.find(row => row.keys.includes('useaddin'))?.keyOptions, ['ИспользоватьКомпонентуVanessaExt', 'useaddin']);
    const nested = fields.find(row => row.keys.includes('КлиентТестирования.ДанныеКлиентовТестирования'))!;
    assert.ok(nested.keyOptions.includes('КлиентТестирования.ДанныеКлиентовТестирования'));
    assert.equal(nested.keyOptions.includes('КлиентТестирования'), false);
});

const threshold = {
    key: 'МаксимальноеКоличествоУпавшихСценариев', aliases: ['MaxFailedScenariosCount'],
    value: '0', valueKind: 'number', description: 'Stop when the number of failed scenarios reaches this limit.'
};

test('online parameter catalog selects the installed release, rejects a different version, and keeps a validated cache', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-va-online-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    await fs.mkdir(path.join(root, 'docs'));
    await fs.writeFile(path.join(root, 'docs/Changelog.md'), '## 1.2.043.54\n');
    let version = '1.2.043.52';
    let requests = 0;
    const options = { mode: 'online' as const, cacheDirectory: path.join(root, 'cache'), fallbackVersion: '1.2.043.52',
        fetch: async (url: URL) => {
            requests++;
            assert.equal(url.pathname, '/alexiosus/KOTfor1C/step-catalogs/1.2.043.54/parameters.json');
            return { status: 200, body: new TextEncoder().encode(JSON.stringify({ schemaVersion: 1, vanessaVersion: version, definitions: [threshold] })) };
        } };
    assert.equal((await loadVanessaParameterCatalogSnapshot(root, root, options)).authoritative, false);
    version = '1.2.043.54';
    const catalog = await loadVanessaParameterCatalogSnapshot(root, root, options);
    assert.equal(catalog.source, 'online');
    assert.deepEqual(catalog.definitions, [threshold]);
    assert.deepEqual(await loadVanessaParameterCatalogSnapshot(root, root, { ...options, cachedOnly: true }), catalog);
    assert.equal(requests, 2);

    const parameter = { key: threshold.key, value: '2', valueKind: 'number' as const, aliases: threshold.aliases };
    assert.deepEqual(applyAdditionalVanessaParameters({ MaxFailedScenariosCount: 1 }, [{ ...parameter, overrideExisting: false }]).value,
        { MaxFailedScenariosCount: 1 });
    assert.deepEqual(applyAdditionalVanessaParameters({ MaxFailedScenariosCount: 1 }, [{ ...parameter, overrideExisting: true }]).value,
        { MaxFailedScenariosCount: 2 });
});

test('offline mode exports only the selected EPF and regenerates when its bytes change', async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kot-va-offline-'));
    t.after(() => fs.rm(root, { force: true, recursive: true }));
    const epf = path.join(root, 'selected.epf');
    const dump = path.join(root, 'dump');
    await fs.writeFile(epf, 'epf-1');
    await fs.mkdir(path.join(dump, 'Ext'), { recursive: true });
    await fs.mkdir(path.join(dump, 'Forms/УправляемаяФорма/Ext/Form'), { recursive: true });
    await fs.writeFile(path.join(dump, 'Ext/ObjectModule.bsl'), `Функция СтруктураОбщихНастроек()
Настройки = Новый Структура;
Настройки.Вставить("${threshold.key}", 0);
КонецФункции
Функция ПолучитьВерсиюОбработки()
Версия = "1.2.043.54";
КонецФункции`);
    await fs.writeFile(path.join(dump, 'Forms/УправляемаяФорма/Ext/Form/Module.bsl'), `Функция ТаблицаИменаКлючейОбщихНастроек()
ТаблицаИменНоваяСтрока("${threshold.key}", "${threshold.aliases[0]}", ТаблицаИмен, НижнийРегистр);
КонецФункции`);
    let exports = 0;
    let requests = 0;
    const options: VanessaParameterCatalogOptions = { mode: 'offline', cacheDirectory: path.join(root, 'cache'),
        fetch: async () => { requests++; throw new Error('Offline mode contacted the network'); },
        exportSources: async (selected, read) => {
            assert.equal(selected, epf);
            exports++;
            return read(dump);
        } };
    const catalog = await loadVanessaParameterCatalogSnapshot(epf, root, options);
    assert.equal(catalog.source, 'local');
    assert.equal(catalog.version, '1.2.043.54');
    assert.deepEqual(catalog.definitions, [{ ...threshold, description: threshold.aliases[0] }]);
    assert.deepEqual(await loadVanessaParameterCatalogSnapshot(epf, root, options), catalog);
    assert.equal(exports, 1);
    await fs.writeFile(epf, 'epf-2');
    assert.deepEqual(await loadVanessaParameterCatalogSnapshot(epf, root, options), catalog);
    assert.equal(exports, 2);
    assert.equal(requests, 0);
});
