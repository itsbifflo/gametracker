import assert from 'node:assert/strict';
import test from 'node:test';

class DialogElement extends EventTarget {
    constructor() {
        super();
        const classes = new Set();
        this.classList = {
            add: (...values) => values.forEach(value => classes.add(value)),
            remove: (...values) => values.forEach(value => classes.delete(value)),
            contains: value => classes.has(value),
            toggle: (value, enabled) => enabled ? classes.add(value) : classes.delete(value)
        };
        this.label = {};
    }
    querySelector() { return this.label; }
    focus() {}
    click() { this.dispatchEvent(new Event('click')); }
}

const nodes = Object.fromEntries([
    'custom-dialog-backdrop', 'custom-dialog-card', 'custom-dialog-icon',
    'custom-dialog-title', 'custom-dialog-message',
    'btn-custom-dialog-cancel', 'btn-custom-dialog-confirm'
].map(id => [id, new DialogElement()]));
globalThis.window = { matchMedia: () => ({ matches: false }) };
globalThis.document = Object.assign(new EventTarget(), {
    body: {},
    activeElement: null,
    getElementById: id => nodes[id] || null,
    querySelector: () => null,
    querySelectorAll: () => []
});

const { customAlert, customConfirm } = await import('../js/core.js');
const title = nodes['custom-dialog-title'];
const confirm = nodes['btn-custom-dialog-confirm'];
const cancel = nodes['btn-custom-dialog-cancel'];

test('a background alert cannot replace or accept a destructive confirmation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deletion = customConfirm('Delete the library?', {
        title: 'Delete All Data?', confirmText: 'Delete', type: 'error'
    });
    const error = customAlert('A background write failed.', { title: 'Storage Error' });
    await Promise.resolve();

    assert.equal(title.textContent, 'Delete All Data?');
    assert.equal(confirm.label.textContent, 'Delete');
    cancel.click();
    t.mock.timers.tick(249);
    await Promise.resolve();
    assert.equal(title.textContent, 'Delete All Data?');

    t.mock.timers.tick(1);
    assert.equal(await deletion, false);
    await Promise.resolve();
    assert.equal(title.textContent, 'Storage Error');
    assert.equal(confirm.label.textContent, 'OK');
    confirm.click();
    t.mock.timers.tick(250);
    await error;
    assert.equal(await deletion, false);
});

test('acknowledging an alert never accepts a queued confirmation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const error = customAlert('A background write failed.', { title: 'Storage Error' });
    let deletionSettled = false;
    const deletion = customConfirm('Delete the library?', { title: 'Delete All Data?' });
    deletion.then(() => { deletionSettled = true; });
    await Promise.resolve();

    confirm.click();
    confirm.click();
    t.mock.timers.tick(250);
    await error;
    await Promise.resolve();
    assert.equal(title.textContent, 'Delete All Data?');
    assert.equal(deletionSettled, false);

    cancel.click();
    t.mock.timers.tick(250);
    assert.equal(await deletion, false);
});
