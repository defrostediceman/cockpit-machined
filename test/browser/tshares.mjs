// Directories of the host that the virtual machine cmtest-fu shares, which tfirst.mjs makes.
// just vm-check makes them, and looks into the guest.
// Steps (CMTEST_STEPS): bad add twice restart look remove
import { start, steps } from './lib.mjs';
import { id, state, GUEST } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-fu'; const K = id(n); const D = '#vm-add-share-dialog';
const gone = dialog => f.locator(dialog).waitFor({ state: 'detached', timeout: 30000 });
const open = async (source, target, readOnly) => {
    await f.click(K + '-share-add');
    const input = f.locator(D + ' .pf-v6-c-text-input-group__text-input, ' + D + ' [role=combobox]').first();
    await input.fill(source);
    await f.locator('[role=option]:not([disabled])', { hasText: new RegExp(`^${source}/$`) }).click({ timeout: 15000 });
    await f.fill('#vm-share-target', target);
    await f.locator('#vm-share-read-only').setChecked(readOnly);
};
const add = async (index, ...share) => {
    await open(...share);
    await shot('shares-add');
    await f.click(D + '-apply');
    await gone(D);
    await f.locator(`${K}-share-${index}-source`, { hasText: new RegExp(`^${share[0]}$`) }).waitFor({ timeout: 15000 });
};
await f.click(K + '-name');
await steps(t, 'shares', {
    bad: async () => {
        await open('/var/tmp/cmtest-share', 'media', false);
        await f.locator(D + '-apply[disabled]').waitFor({ timeout: 5000 });
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(D);
    },
    add: async () => {
        await add(0, '/var/tmp/cmtest-share', '/media/cmtest', false);
        await add(1, '/var/tmp/cmtest-share-ro', '/media/cmtest-ro', true);
    },
    twice: async () => {
        await open('/var/tmp/cmtest-share', '/media/cmtest', false);
        await f.click(D + '-apply');
        await f.locator(D, { hasText: 'already mounted at /media/cmtest' }).waitFor({ timeout: 10000 });
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(D);
    },
    restart: async () => {
        await f.click(K + '-shutdown-button'); await f.click(K + '-off-confirm');
        await f.locator(K + '-run:not([disabled])').waitFor({ timeout: GUEST });
        await page.waitForTimeout(2000);
        await f.click(K + '-run');
        await state(f, n, 'Running', 120000);
    },
    look: async () => {
        await f.locator(K + '-shares').scrollIntoViewIfNeeded();
        await shot('shares');
        return await f.locator(K + '-shares').innerText();
    },
    remove: async () => {
        await f.click(K + '-share-0-remove');
        await f.click('#vm-remove-share-dialog-apply');
        await gone('#vm-remove-share-dialog');
        await f.locator(K + '-share-1-source').waitFor({ state: 'detached', timeout: 15000 });
        await f.locator(K + '-share-0-source', { hasText: '/var/tmp/cmtest-share-ro' }).waitFor({ timeout: 15000 });
    },
}, 'bad add twice restart look remove');
