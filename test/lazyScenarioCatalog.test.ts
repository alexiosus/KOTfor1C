import assert from 'node:assert/strict';
import test from 'node:test';
import { LazyScenarioCatalog } from '../src/lazyScenarioCatalog';
import { buildScenarioCatalog } from '../src/scenarioCatalog';

const emptyCatalog = buildScenarioCatalog([]);

test('three concurrent catalog requests load and publish only once', async () => {
    let loadCount = 0;
    const published: unknown[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
        release = resolve;
    });
    const state = new LazyScenarioCatalog(async () => {
        loadCount += 1;
        await gate;
        return emptyCatalog;
    }, catalog => published.push(catalog));

    const first = state.ensureLoaded();
    const second = state.ensureLoaded();
    const third = state.ensureLoaded();
    assert.equal(loadCount, 1);
    release();
    assert.equal(await first, emptyCatalog);
    assert.equal(await second, emptyCatalog);
    assert.equal(await third, emptyCatalog);
    state.replace(emptyCatalog);
    assert.deepEqual(published, [emptyCatalog]);
    const updated = buildScenarioCatalog([]);
    state.update(() => updated);
    assert.deepEqual(published, [emptyCatalog, updated]);
});

test('invalidation stays lazy until the next ensure call', async () => {
    let loadCount = 0;
    const state = new LazyScenarioCatalog(async () => {
        loadCount += 1;
        return emptyCatalog;
    });

    await state.ensureLoaded();
    state.invalidate();
    assert.equal(loadCount, 1);
    assert.equal(state.isDirty, true);
    await state.ensureLoaded();
    assert.equal(loadCount, 2);
});

test('retries after a failed load and does not publish a partial value', async () => {
    let loadCount = 0;
    const state = new LazyScenarioCatalog(async () => {
        loadCount += 1;
        if (loadCount === 1) {
            throw new Error('scan failed');
        }
        return emptyCatalog;
    });

    await assert.rejects(state.ensureLoaded(), /scan failed/);
    assert.equal(state.current, null);
    assert.equal(await state.ensureLoaded(), emptyCatalog);
    assert.equal(loadCount, 2);
});

test('update does not initialize an unloaded state', () => {
    let transformed = false;
    const state = new LazyScenarioCatalog(async () => emptyCatalog);

    assert.equal(state.update(catalog => {
        transformed = true;
        return catalog;
    }), false);
    assert.equal(transformed, false);
});

test('update does not publish incremental changes over a dirty catalog', async () => {
    const state = new LazyScenarioCatalog(async () => emptyCatalog);
    await state.ensureLoaded();
    state.invalidate();

    assert.equal(state.update(catalog => catalog), false);
    assert.equal(state.isDirty, true);
});

test('a checkout during scanning discards the old branch result and loads the current branch', async () => {
    const published: unknown[] = [];
    const oldCatalog = buildScenarioCatalog([]);
    const newCatalog = buildScenarioCatalog([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let loads = 0;
    const state = new LazyScenarioCatalog(async () => {
        if (++loads === 1) { await gate; return oldCatalog; }
        return newCatalog;
    }, catalog => published.push(catalog));
    const first = state.ensureLoaded();
    state.invalidate();
    const second = state.ensureLoaded();
    release();
    assert.equal(await first, newCatalog);
    assert.equal(await second, newCatalog);
    assert.equal(state.current, newCatalog);
    assert.equal(published.length, 1);
    assert.equal(published[0], newCatalog);
    assert.equal(loads, 2);
});

test('a superseded scan failure is retried instead of failing the new branch load', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let loads = 0;
    const state = new LazyScenarioCatalog(async () => {
        if (++loads === 1) { await gate; throw new Error('old branch files disappeared'); }
        return emptyCatalog;
    });
    const ready = state.ensureLoaded();
    state.invalidate();
    release();
    assert.equal(await ready, emptyCatalog);
    assert.equal(loads, 2);
});

test('a newer published catalog is not overwritten by an older scan', async () => {
    const oldCatalog = buildScenarioCatalog([]);
    const currentCatalog = buildScenarioCatalog([]);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let loads = 0;
    const state = new LazyScenarioCatalog(async () => { loads++; await gate; return oldCatalog; });
    const ready = state.ensureLoaded();
    state.replace(currentCatalog);
    release();
    assert.equal(await ready, currentCatalog);
    assert.equal(state.current, currentCatalog);
    assert.equal(loads, 1);
});
