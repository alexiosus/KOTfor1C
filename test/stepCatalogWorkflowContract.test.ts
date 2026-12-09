import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

function projectFile(relativePath: string): string {
    return fs.readFileSync(path.join(__dirname, '../..', relativePath), 'utf8');
}

test('catalog workflow is append-only, serialized, and uses noreply commit identity', () => {
    const source = projectFile('.github/workflows/publish-step-catalogs.yml');

    assert.match(source, /runs-on: ubuntu-24\.04/);
    assert.match(source, /uses: actions\/checkout@v7/);
    assert.match(source, /uses: actions\/setup-node@v7/);
    assert.match(source, /permissions:\s*\n\s*contents: write/);
    assert.match(source, /concurrency:/);
    assert.match(source, /cancel-in-progress: false/);
    assert.match(source, /step-catalogs/);
    assert.match(source, /48015759\+alexiosus@users\.noreply\.github\.com/);
    assert.match(source, /npm run generate:step-catalog/);
    assert.match(source, /--source-root "\$SOURCE_ROOT"/);
    assert.match(source, /--timestamp "\$SOURCE_TIMESTAMP"/);
    assert.match(source, /--output "\$PUBLICATION_ROOT"/);
    assert.equal(source.match(/vanessa-automation\/archive\//g)?.length, 1);
    assert.doesNotMatch(source, /git -C "\$REFERENCE_ROOT" checkout/);
    assert.doesNotMatch(source, /1cv8|DumpExternalDataProcessorOrReportToFiles/i);
    assert.doesNotMatch(source, /--force|push --force/);
});

test('catalog workflow validates generated output before publishing only catalog artifacts', () => {
    const source = projectFile('.github/workflows/publish-step-catalogs.yml');

    assert.match(source, /node --test[\s\S]*out\/test\/stepCatalogGenerator\.test\.js/);
    assert.match(source, /index\.json/);
    assert.match(source, /path\.join\(root, entry\.path\)/);
    assert.match(source, /replace\(\/\^catalog\/, 'generation-report'\)/);
    assert.match(source, /node tools\/updateVanessaParameterCatalog\.cjs[\s\S]*"\$PUBLICATION_ROOT\/\$VERSION\/parameters\.json" "\$VERSION"/);
    assert.match(source, /"\$VERSION"\/\*\.json/);
    for (const reportField of [
        'categorizedStepCount',
        'uncategorizedStepCount',
        'unmatchedRegistrationCount',
        'conflictingCategoryMappings',
        'untranslatableCategorySegments'
    ]) {
        assert.match(source, new RegExp(reportField));
    }
    assert.match(source, /diff --cached --quiet/);
});

test('versioned catalog settings are folder scoped and expose no legacy HTML source', () => {
    const packageJson = JSON.parse(projectFile('package.json'));
    const diagnostics = packageJson.contributes.configuration.find(
        (section: { title: string }) => section.title === '%config.diagnosticsSettings.title%'
    );
    const properties = diagnostics.properties;

    assert.deepEqual(properties['kotTestToolkit.steps.vanessaVersion'], {
        type: 'string',
        default: '',
        scope: 'resource',
        pattern: '^(|v?\\d+\\.\\d+\\.\\d+\\.\\d+)$',
        description: '%config.stepsVanessaVersion.description%',
        order: 1
    });
    assert.equal(
        properties['kotTestToolkit.steps.catalogIndexUrl'].default,
        'https://raw.githubusercontent.com/alexiosus/KOTfor1C/step-catalogs/index.json'
    );
    assert.equal(properties['kotTestToolkit.steps.catalogIndexUrl'].scope, 'resource');
    assert.equal(properties['kotTestToolkit.steps.externalUrl'], undefined);
});

test('diagnostic codes can be ignored with a resource-scoped configuration', () => {
    const packageJson = JSON.parse(projectFile('package.json'));
    const diagnostics = packageJson.contributes.configuration.find(
        (section: { title: string }) => section.title === '%config.diagnosticsSettings.title%'
    );
    const setting = diagnostics.properties['kotTestToolkit.diagnostics.ignoredCodes'];

    assert.equal(setting.type, 'array');
    assert.equal(setting.scope, 'resource');
    assert.deepEqual(setting.default, []);
    assert.equal(setting.uniqueItems, true);
    assert.ok(setting.items.enum.includes('kotTestToolkit.missingQuotes'));
    assert.ok(setting.items.enum.includes('kotTestToolkit.unknownStep'));
    assert.ok(setting.items.enum.includes('kotTestToolkit.duplicateScenarioCode'));
});

test('generator build output and development inputs are excluded from the VSIX', () => {
    const ignore = projectFile('.vscodeignore');

    assert.match(ignore, /^out\/tools\/\*\*$/m);
    assert.match(ignore, /^tools\/step-catalog\/\*\*$/m);
    assert.match(ignore, /^test\/fixtures\/step-catalog\/\*\*$/m);
});

test('tests, internal plans, agent settings, and build configs are excluded from the VSIX', () => {
    const ignore = projectFile('.vscodeignore');

    for (const developmentOnlyPath of [
        '.claude/**',
        '.github/**',
        '.superpowers/**',
        'docs/superpowers/**',
        'test/**',
        'artifacts/**',
        'examples/kot-workshop/.vscode/kot-runtime/**',
        'examples/kot-workshop/tools/**',
        'examples/kot-workshop/build/**',
        'examples/kot-workshop/libraries/step_definitions/**',
        'examples/kot-workshop/libraries/step_definitions-src/**',
        'examples/kot-workshop/libraries/user-steps/*.kot-import.json',
        'eslint.config.mjs',
        'tsconfig.json'
    ]) {
        assert.equal(
            ignore.split(/\r?\n/u).includes(developmentOnlyPath),
            true,
            `${developmentOnlyPath} must not be published in the VSIX`
        );
    }
});
