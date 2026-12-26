// Snapshots and larger disks of the virtual machine cmtest-alp that talp.mjs makes, which is shut off.
// Steps (CMTEST_STEPS): running create restore remove grow
import { start, steps } from './lib.mjs';
const t = await start();
const { f, shot } = t;
const K = '#machine-cmtest-alp-system';
const gone = d => f.locator(d).waitFor({ state: 'detached', timeout: 120000 });
await f.click(K + '-name');
await f.locator(K + '-snapshot-create').waitFor({ timeout: 20000 });
await steps(t, 'snap', {
    running: async () => { await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: 60000 }); await f.locator(K + '-snapshot-create[disabled]').waitFor({ timeout: 10000 }); await f.locator(K + '-image-grow[disabled]').waitFor({ timeout: 10000 }) },
    create: async () => { await f.click(K + '-snapshot-create:not([disabled])'); await f.fill('#vm-snapshot-description', 'before "the" $update'); await f.click('#vm-snapshot-dialog-apply:not([disabled])'); await gone('#vm-snapshot-dialog'); await f.locator(K + '-snapshot-0-description', { hasText: 'before "the" $update' }).waitFor({ timeout: 10000 }); await f.locator(K + '-snapshots').scrollIntoViewIfNeeded(); await shot('snap'); return await f.locator(K + '-snapshots').innerText() },
    restore: async () => { await f.click(K + '-snapshot-0-restore:not([disabled])'); await shot('snap-restore'); await f.click('#vm-snapshot-restore-dialog-apply'); await gone('#vm-snapshot-restore-dialog') },
    remove: async () => { await f.click(K + '-snapshot-0-delete'); await f.click('#vm-snapshot-delete-dialog-apply'); await gone('#vm-snapshot-delete-dialog'); await f.locator(K + '-snapshot-0-delete').waitFor({ state: 'detached', timeout: 10000 }) },
    grow: async () => { await f.click(K + '-image-grow:not([disabled])'); await f.fill('#vm-grow-disk-size', '3'); await f.locator('#vm-grow-disk-dialog-apply[disabled]').waitFor({ timeout: 5000 }); await f.fill('#vm-grow-disk-size', '60000'); await f.locator('#vm-free-space.pf-m-warning').waitFor({ timeout: 10000 }); await f.fill('#vm-grow-disk-size', '5'); await f.locator('#vm-free-space').waitFor(); await shot('snap-grow'); await f.click('#vm-grow-disk-dialog-apply:not([disabled])'); await gone('#vm-grow-disk-dialog'); await f.locator(K + '-disks', { hasText: '5 GiB' }).waitFor({ timeout: 10000 }); return await f.locator(K + '-disks').innerText() },
});
