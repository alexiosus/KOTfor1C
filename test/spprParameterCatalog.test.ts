import assert from 'node:assert/strict';
import test from 'node:test';
import { extractSpprParameterCatalog } from '../src/spprParameterCatalog';

test('compiler parameter metadata joins CLI aliases to localized form and attribute help', () => {
    const metadata = `<MetaDataObject><ExternalDataProcessor>
      <Properties><Name>СборкаТекстовСценариев</Name></Properties>
      <ChildObjects><Attribute><Properties><Name>КаталогСценариев</Name>
        <Synonym><v8:item><v8:lang>en</v8:lang><v8:content>Scenario folder</v8:content></v8:item></Synonym>
        <ToolTip><v8:item><v8:lang>en</v8:lang><v8:content>Input folder</v8:content></v8:item></ToolTip>
      </Properties></Attribute></ChildObjects>
    </ExternalDataProcessor></MetaDataObject>`;
    const form = `<Form><ChildItems><InputField><DataPath>Объект.КаталогСценариев</DataPath>
      <Title><v8:item><v8:lang>ru</v8:lang><v8:content>Каталог сценариев</v8:content></v8:item></Title>
      <ToolTip><v8:item><v8:lang>ru</v8:lang><v8:content>Путь к сценариям</v8:content></v8:item></ToolTip>
      </InputField></ChildItems></Form>`;
    const module = `Если СтруктураПараметров.Свойство("ScenarioFolder") Тогда
        Объект.КаталогСценариев = СокрЛП(
            СтруктураПараметров["scenariofolder"]);
      КонецЕсли;
      Если СтруктураПараметров.Свойство("CustomCompilerFlag") Тогда
      КонецЕсли;
      // Объект.КаталогСценариев = СтруктураПараметров.Ignored;`;
    assert.deepEqual(extractSpprParameterCatalog(metadata, [form], [module]), [{ key: 'ScenarioFolder',
        ru: { name: 'Каталог сценариев', description: 'Путь к сценариям' },
        en: { name: 'Scenario folder', description: 'Input folder' }
    }, { key: 'CustomCompilerFlag' }]);
    assert.deepEqual(extractSpprParameterCatalog(metadata.replace('СборкаТекстовСценариев', 'ДругаяОбработка'), [form], [module]), []);
});
