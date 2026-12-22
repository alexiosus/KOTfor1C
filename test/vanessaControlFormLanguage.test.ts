import assert from 'node:assert/strict';
import test from 'node:test';
import * as api from '../src/vanessaControlFormLanguage';
import type { BuiltInStepDefinition } from '../src/stepCatalog';
const steps: BuiltInStepDefinition[] = [{ id: 'own', ru: { pattern: 'И я ввожу "%1 Значение" в поле "%2 Имя"', description: '' },
    en: { pattern: 'And I input "%1 Value" in the field named "%2 Name"', description: '' } }];
test('form-check translation uses paired catalog patterns and preserves quoted arguments, tables and docstrings', () => {
    const result = api.translateVanessaFormSteps('И я ввожу \'Русский текст\' в поле "Own"\n  | Русский текст |\nИ текст\n  """\n  И я ввожу "literal" в поле "literal"\n  """', steps, 'en');
    assert.equal(result.text, 'And I input \'Русский текст\' in the field named "Own"\n  | Русский текст |\nИ текст\n  """\n  И я ввожу "literal" в поле "literal"\n  """');
    assert.equal(result.untranslated, 1);
});
test('ambiguous translations are left intact and English invocations are preserved', () => {
    const english = 'And I input "Русский текст" in the field named "Own"';
    assert.equal(api.translateVanessaFormSteps(english, steps, 'en').text, english);
    assert.equal(api.translateVanessaFormSteps(english, steps, 'en').untranslated, 0);
    const ambiguous = [...steps, { ...steps[0], id: 'different', en: { pattern: 'And different "%1 Value" "%2 Name"', description: '' } }];
    const source = 'И я ввожу "Value" в поле "Own"';
    assert.equal(api.translateVanessaFormSteps(source, ambiguous, 'en').text, source);
    assert.equal(api.translateVanessaFormSteps(source, ambiguous, 'en').untranslated, 1);
});

test('native form checks in the requested language do not need a catalog lookup', () => {
    assert.equal(api.needsVanessaFormTranslation('And I input "Русский текст" in the field named "Own"\n    | Русский текст |', 'en'), false);
    assert.equal(api.needsVanessaFormTranslation('И я ввожу "English text" в поле "Own"', 'ru'), false);
    assert.equal(api.needsVanessaFormTranslation('И я ввожу "Value" в поле "Own"', 'en'), true);
    assert.equal(api.needsVanessaFormTranslation('And я ввожу "Value" в поле "Own"', 'en'), true);
    assert.equal(api.needsVanessaFormTranslation('And I input text\n    """\n    И текст\n    """', 'en'), false);
});
test('a Windows path ending in a backslash is a literal argument, including before the closing quote', () => {
    const text = 'И я ввожу "C:\\tmp\\" в поле "Own"';
    assert.equal(api.translateVanessaFormSteps(text, steps, 'en').text, 'And I input "C:\\tmp\\" in the field named "Own"');
});

test('editor translation keeps line endings, compiler and outline arguments, and docstring payloads', () => {
    const clipboard: BuiltInStepDefinition = { id: 'clipboard',
        en: { pattern: 'And I place "%1 Line" text to the clipboard', description: '' },
        ru: { pattern: 'И я помещаю в буфер обмена строку "%1 Текст"', description: '' } };
    const source = [
        'И я ввожу [Amount] в поле <Field>', 'И я ввожу [Amount] в поле <Field>', '  | [Amount] |',
        'И я помещаю в буфер обмена строку', '  """', '  #IF [Amount] >= 10', 'И я ввожу "literal" в поле "literal"', '  """', 'И свой шаг'
    ].join('\r\n');
    const translated = api.translateVanessaFormSteps(source, [...steps, clipboard], 'en', { start: 1, end: 8 });
    assert.equal(translated.text, source.replace('И я ввожу [Amount] в поле <Field>\r\n  |', 'And I input [Amount] in the field named <Field>\r\n  |')
        .replace('И я помещаю в буфер обмена строку', 'And I place text to the clipboard'));
    assert.equal(translated.untranslated, 1);
});
