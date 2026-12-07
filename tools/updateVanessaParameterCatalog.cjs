// Read the official source checkout; no network access or BSL execution is performed.
const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');
const root = path.resolve(__dirname, '..');
const [objectFile, formFile, docsFile, jsonFile, expectedVersion] = process.argv.slice(2);
if (!objectFile || !formFile) {
    throw new Error('Usage: node tools/updateVanessaParameterCatalog.cjs <ObjectModule.bsl> <Form/Module.bsl> [JsonParamsRU.md] [output.json] [expectedVersion]');
}
const compiled = esbuild.buildSync({ entryPoints: [path.join(root, 'src/vanessaParameterParser.ts')], bundle: true, platform: 'node', format: 'cjs', write: false });
const parser = { exports: {} };
new Function('module', 'exports', compiled.outputFiles[0].text)(parser, parser.exports);
const objectSource = fs.readFileSync(objectFile, 'utf8');
const entries = parser.exports.parseVanessaParameterSources(objectSource, fs.readFileSync(formFile, 'utf8'),
    docsFile && fs.existsSync(docsFile) ? fs.readFileSync(docsFile, 'utf8') : '');
const version = parser.exports.parseVanessaParameterSourceVersion(objectSource);
if (entries.length < 100) { throw new Error('Incomplete Vanessa sources: expected at least 100 settings.'); }
if (!version) { throw new Error('Could not identify the Vanessa version from the object module.'); }
if (expectedVersion && version !== expectedVersion) { throw new Error(`Vanessa source version ${version} does not match ${expectedVersion}.`); }
if (jsonFile) {
    const content = JSON.stringify({ schemaVersion: 1, vanessaVersion: version, definitions: entries }, null, 2) + '\n';
    if (!fs.existsSync(jsonFile)) { fs.writeFileSync(jsonFile, content, { flag: 'wx' }); }
    else if (fs.readFileSync(jsonFile, 'utf8') !== content) { throw new Error(`An immutable Vanessa parameter catalog already exists at ${jsonFile}.`); }
} else {
    fs.writeFileSync(path.join(root, 'src/vanessaParameterCatalog.generated.ts'),
        '// Generated from Pr-Mex/vanessa-automation: СтруктураОбщихНастроек and ИменаКлючейОбщихНастроек.\n'
        + '// Regenerate with tools/updateVanessaParameterCatalog.cjs; do not edit by hand.\n'
        + "import type { VanessaParameterDefinition } from './vanessaParameterParser';\n"
        + 'export const VANESSA_PARAMETER_CATALOG_VERSION = ' + JSON.stringify(version) + ';\n'
        + 'export const VANESSA_PARAMETER_CATALOG: readonly VanessaParameterDefinition[] = ' + JSON.stringify(entries, null, 2) + ';\n');
}
console.log(`Generated ${entries.length} Vanessa settings.`);
