// The page for system extensions: the cmtest-* extensions that just vm-check puts on the host.
// Steps (CMTEST_STEPS): look off on boot merge remove check update refuse add, and with a configuration extension,
// by themselves, conffiles confback confdir
// What the host has after them is checked from the host, by just vm-check.
import { start, steps } from './lib.mjs';
const t = await start('machined/extensions');
const { f } = t;
await f.locator('#extensions-list').waitFor({ timeout: 20000 });
const row = n => f.locator(`tbody:has(tr[data-row-name="${n}"])`);
const state = async (n, text) => { await row(n).locator('.pf-v6-c-label', { hasText: text }).waitFor({ timeout: 20000 }); return n + ': ' + text };
const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
const shot = name => t.shot('ext-' + name);
const off = async (n, duration) => {
    await f.click(`#extensions-sysext-${n}-off`);
    await f.check(`#extensions-off-dialog-${duration}`);
    await shot('off');
    await f.click('#extensions-off-dialog-apply');
    await gone(f.locator('#extensions-off-dialog'));
    return await state(n, 'Off');
};
const file = path => f.locator(`tr[data-file="/etc/cmtest/${path}"]`);
const openFiles = async () => {
    await row('cmtest-conf').waitFor({ timeout: 20000 });
    if (await f.locator('.extensions-files').count() == 0) {
        await row('cmtest-conf').locator('.pf-v6-c-table__toggle button').first().click();
        await row('cmtest-conf').getByRole('tab', { name: 'Files' }).click();
    }
    await file('kept').waitFor({ timeout: 20000 });
};
const back = async path => {
    await file(path).locator('.extensions-file-restore').click();
    await f.locator('#extensions-restore-dialog-apply:not([disabled])').waitFor({ timeout: 20000 });
    await shot('restore');
    const text = await f.locator('#extensions-restore-dialog').innerText();
    await f.click('#extensions-restore-dialog-apply');
    await gone(f.locator('#extensions-restore-dialog'));
    return text;
};
await steps(t, 'ext', {
    look: async () => {
        await state('cmtest-good', 'Merged');
        await state('cmtest-old', 'Not for this host');
        await row('cmtest-old').locator('.pf-v6-c-table__toggle button').click();
        await f.getByText('It is for fedora 1, and this host is fedora').waitFor({ timeout: 20000 });
        await shot('look');
        return (await f.locator('#extensions-list tbody tr').first().innerText());
    },
    off: () => off('cmtest-good', 'permanent'),
    boot: () => off('cmtest-good', 'boot'),
    on: async () => {
        await f.click('#extensions-sysext-cmtest-good-on');
        return await state('cmtest-good', 'Merged');
    },
    // one that was put there behind the back of the page
    merge: async () => {
        await f.locator('#extensions-pending', { hasText: 'cmtest-late' }).waitFor({ timeout: 20000 });
        await shot('pending');
        await f.click('#extensions-merge');
        await gone(f.locator('#extensions-pending'));
        return await state('cmtest-late', 'Merged');
    },
    remove: async () => {
        await f.click('#extensions-sysext-cmtest-late-actions');
        await f.getByRole('menuitem', { name: 'Remove' }).click();
        await shot('remove');
        await f.click('#extensions-remove-dialog-apply');
        await gone(f.locator('#extensions-remove-dialog'));
        await gone(row('cmtest-late'));
    },
    check: async () => {
        await f.click('#extensions-check');
        await f.locator('#extensions-sysext-cmtest-up-update', { hasText: 'Update to 2' }).waitFor({ timeout: 30000 });
        await shot('check');
    },
    update: async () => {
        await f.click('#extensions-check');
        await f.click('#extensions-sysext-cmtest-up-update');
        await row('cmtest-up').locator('td[data-label="Version"]', { hasText: '2' }).waitFor({ timeout: 30000 });
        await gone(f.locator('#extensions-sysext-cmtest-up-update'));
        return await state('cmtest-up', 'Merged');
    },
    // nothing is kept of what cannot be checked
    refuse: async () => {
        await f.click('#extensions-add');
        await f.fill('#extensions-add-dialog-url', 'http://127.0.0.1:8099/cmtest-web-1.0.raw');
        const name = await f.inputValue('#extensions-add-dialog-name');
        await f.click('#extensions-add-dialog-apply');
        await f.locator('#extensions-add-dialog .pf-v6-c-alert.pf-m-danger').waitFor({ timeout: 60000 });
        await shot('refuse');
        return name + ': ' + await f.locator('#extensions-add-dialog .pf-v6-c-alert.pf-m-danger').innerText();
    },
    add: async () => {
        await f.click('#extensions-add');
        await f.fill('#extensions-add-dialog-url', 'http://127.0.0.1:8099/cmtest-web-1.0.raw');
        await f.selectOption('#extensions-add-dialog-verify', 'checksum');
        await f.click('#extensions-add-dialog-apply');
        await gone(f.locator('#extensions-add-dialog'));
        return await state('cmtest-web', 'Merged');
    },
    // which files of a configuration extension are in use
    conffiles: async () => {
        await openFiles();
        await row('cmtest-conf').locator('.extensions-hidden', { hasText: '5 files' }).waitFor({ timeout: 20000 });
        if (await f.locator('#extensions-pending').count())
            throw new Error('what was merged a moment ago is said not to be');
        await shot('files');
        const states = {};
        for (const path of ['kept', 'changed', 'deleted', 'gone/one', 'gone/two', 'again/one'])
            states[path] = await file(path).getAttribute('data-state') + (await file(path).locator('.extensions-file-restore').count() ? '+' : '');
        const expected = '{"kept":"used","changed":"changed+","deleted":"deleted+","gone/one":"deleted+","gone/two":"deleted+","again/one":"replaced"}';
        if (JSON.stringify(states) != expected)
            throw new Error('not the states of the files: ' + JSON.stringify(states));
        return '5 files changed';
    },
    confback: async () => {
        await openFiles();
        const text = await back('changed');
        if (!text.includes('-shipped changed') || !text.includes('+local changed'))
            throw new Error('the dialog does not say what is lost: ' + text);
        await f.locator('tr[data-file="/etc/cmtest/changed"][data-state="used"]').waitFor({ timeout: 30000 });
        return 'back';
    },
    confdir: async () => {
        await openFiles();
        const text = await back('gone/one');
        if (!text.includes('/etc/cmtest/gone/two'))
            throw new Error('the dialog does not name all that comes back: ' + text);
        await f.locator('tr[data-file="/etc/cmtest/gone/two"][data-state="used"]').waitFor({ timeout: 30000 });
        return 'both files are back';
    },
}, 'look off on boot on merge remove check update refuse add');
