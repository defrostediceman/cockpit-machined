// Snapshots and larger disks of the virtual machine cmtest-alp that talp.mjs makes, which runs for the steps
// with "running" in their names, and is shut off for the others.
// Steps (CMTEST_STEPS): running create-running grow-running create restore remove grow
import { start, steps } from './lib.mjs';
const t = await start();
const { f, shot } = t;
const K = '#machine-cmtest-alp-system';
const gone = d => f.locator(d).waitFor({ state: 'detached', timeout: 120000 });
const create = async (description, hint) => {
    await f.click(K + '-snapshot-create:not([disabled])');
    await f.locator('#vm-snapshot-dialog', { hasText: hint }).waitFor({ timeout: 10000 });
    await f.fill('#vm-snapshot-description', description);
    await shot('snap-create');
    await f.click('#vm-snapshot-dialog-apply:not([disabled])');
    await gone('#vm-snapshot-dialog');
    await f.locator(K + '-snapshot-0-description', { hasText: description }).waitFor({ timeout: 10000 });
    await f.locator(K + '-snapshots').scrollIntoViewIfNeeded();
    await shot('snap');
    return await f.locator(K + '-snapshots').innerText();
};
await f.click(K + '-name');
await f.locator(K + '-snapshot-create').waitFor({ timeout: 20000 });
await steps(t, 'snap', {
    running: async () => { await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: 60000 }); await f.locator(K + '-snapshot-0-restore[aria-disabled=true]').waitFor({ timeout: 10000 }); await f.locator(K + '-snapshot-create:not([disabled])').waitFor({ timeout: 10000 }); await f.locator(K + '-image-grow:not([disabled])').waitFor({ timeout: 10000 }) },
    'create-running': () => create('while it runs', 'not the memory'),
    'grow-running': async () => { await f.click(K + '-disk-0-grow:not([disabled])'); await f.locator('#vm-grow-disk-dialog', { hasText: 'sees the new size immediately' }).waitFor({ timeout: 10000 }); await f.fill('#vm-grow-disk-size', '2'); await f.click('#vm-grow-disk-dialog-apply:not([disabled])'); await gone('#vm-grow-disk-dialog'); await f.locator(K + '-disks', { hasText: /(^|[^.\d])2 GiB/ }).waitFor({ timeout: 10000 }); return await f.locator(K + '-disks').innerText() },
    create: () => create('before "the" $update', 'cannot be started until the snapshot is complete'),
    restore: async () => { await f.click(K + '-snapshot-0-restore:not([aria-disabled=true])'); await shot('snap-restore'); await f.click('#vm-snapshot-restore-dialog-apply'); await gone('#vm-snapshot-restore-dialog') },
    // the latest
    remove: async () => { await f.click(K + '-snapshot-0-delete'); const last = await f.locator(`[id^="${K.slice(1)}-snapshot-"][id$="-delete"]`).count() - 1; await f.click('#vm-snapshot-delete-dialog-apply'); await gone('#vm-snapshot-delete-dialog'); await f.locator(`${K}-snapshot-${last}-delete`).waitFor({ state: 'detached', timeout: 10000 }) },
    grow: async () => { await f.click(K + '-image-grow:not([disabled])'); await f.fill('#vm-grow-disk-size', '3'); await f.locator('#vm-grow-disk-dialog-apply[disabled]').waitFor({ timeout: 5000 }); await f.fill('#vm-grow-disk-size', '60000'); await f.locator('#vm-free-space.pf-m-warning').waitFor({ timeout: 10000 }); await f.fill('#vm-grow-disk-size', '5'); await f.locator('#vm-free-space').waitFor(); await shot('snap-grow'); await f.click('#vm-grow-disk-dialog-apply:not([disabled])'); await gone('#vm-grow-disk-dialog'); await f.locator(K + '-disks', { hasText: '5 GiB' }).waitFor({ timeout: 10000 }); return await f.locator(K + '-disks').innerText() },
});
