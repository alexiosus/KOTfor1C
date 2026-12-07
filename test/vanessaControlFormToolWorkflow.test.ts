import assert from 'node:assert/strict';
import test from 'node:test';
import { collectVanessaFormToolArguments, parseVanessaFormActionsFile } from '../src/vanessaControlFormToolWorkflow';
import { getVanessaFormTools, validateVanessaFormToolArguments } from '../src/vanessaControlFormTools';
import type { VanessaFormToolDescriptor } from '../src/vanessaControlFormTools';
const tool: VanessaFormToolDescriptor = { name: 'get_form_analysis', description: '', inputSchema: { type: 'object', properties: {
    format: { type: 'string', enum: ['elements', 'full'] }, compact: { type: 'boolean' }, max_depth: { type: 'integer', minimum: 1 } }, required: ['format'] } };
test('form tool fields preserve booleans and numbers and omit untouched optional parameters', async () => {
    const actions = ['format', 'full', 'compact', 'false', 'max_depth', 'run'];
    const args = await collectVanessaFormToolArguments(tool, { pick: async (_title, choices) => {
        const id = actions.shift(); assert.ok(choices.some(choice => choice.id === id)); return id;
    }, input: async () => '2' });
    assert.deepEqual(args, { format: 'full', compact: false, max_depth: 2 });
    assert.equal(actions.length, 0);
});
test('cancelled parameter editing never supplies a partial command', async () => {
    let n = 0;
    assert.equal(await collectVanessaFormToolArguments(tool, { pick: async () => n++ === 0 ? 'format' : undefined, input: async () => undefined }), undefined);
});
test('a required missing field prevents Run and optional values can be removed', async () => {
    const actions = ['format', 'elements', 'compact', 'true', 'compact', '__omit', 'run'];
    const args = await collectVanessaFormToolArguments(tool, { pick: async (_title, choices) => {
        if (actions.length === 7) { assert.ok(!choices.some(choice => choice.id === 'run')); }
        const id = actions.shift(); assert.ok(choices.some(choice => choice.id === id)); return id;
    }, input: async () => undefined });
    assert.deepEqual(args, { format: 'elements' });
});

test('a selected local UTF-8 sequence requires Run and never sends a manager-side path', async () => {
    const raw = { name: 'execute_form_actions', description: '', inputSchema: { type: 'object', properties: {
        actions_json: { type: 'string' }, actions_file: { type: 'string' }
    } } };
    const [actionsTool] = getVanessaFormTools([raw]);
    const steps = ['__import_actions', 'run'];
    const encoded = new TextEncoder().encode('\uFEFF[ { "action": "input_text", "element_name": "Name", "value": "Пример" } ]');
    const args = await collectVanessaFormToolArguments(actionsTool, {
        pick: async (_title, choices) => {
            const step = steps.shift();
            assert.ok(choices.some(choice => choice.id === step));
            assert.ok(!choices.some(choice => choice.id === 'actions_file'));
            if (step === '__import_actions') { assert.ok(!choices.some(choice => choice.id === 'run')); }
            return step;
        }, input: async () => undefined, readActionsFile: async () => encoded
    });
    assert.deepEqual(args, { actions_json: '[{"action":"input_text","element_name":"Name","value":"Пример"}]' });
    assert.throws(() => validateVanessaFormToolArguments(actionsTool, { actions_file: 'C:\\private.json' }));
    assert.throws(() => parseVanessaFormActionsFile(new Uint8Array([0xff])));
    assert.throws(() => parseVanessaFormActionsFile(new TextEncoder().encode('[{}]')));
});
