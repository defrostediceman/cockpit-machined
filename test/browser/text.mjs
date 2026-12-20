// The page for system extensions: the cmtest-* extensions that just vm-check puts on the host.
// Steps (CMTEST_STEPS): look off on boot merge remove check update refuse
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
}, 'look off on boot on merge remove check update refuse add');
