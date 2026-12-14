// A virtual machine from an image on the host: cancelled, then made, run and deleted.  Needs CMTEST_IMAGE (see vmlib.mjs).
import { start, steps } from './lib.mjs';
import { D, id, need, dialogGone, pick, remove } from './vmlib.mjs';
const IMAGE = need('CMTEST_IMAGE');
const t = await start();
const { page, f, shot } = t;
// less memory than the test host has
const fill = async n => { await f.click('#import-existing-vm'); await f.fill('#vm-name', n); await pick(f, IMAGE); await f.fill('#vm-memory', '0.5') };
await steps(t, 't6', {
    // how far the import has got when it is cancelled is left to chance: a small image is done
    // before the button can be pressed, and then the machine is there and is deleted
    'cancel-import': async () => {
        await fill('cmtest-can2'); await f.click('#create-vm-edit');
        const button = f.locator(D).getByRole('button', { name: 'Cancel' });
        const cancelled = await button.click({ timeout: 10000 }).then(() => true, () => false);
        await dialogGone(f, 60000);
        if (!cancelled) { await remove(page, f, 'cmtest-can2'); return 'done before it could be cancelled' }
        // also when the import was done by then: the page removes what came
        await f.locator(id('cmtest-can2') + '-state').waitFor({ state: 'detached', timeout: 30000 });
        return 'cancelled';
    },
    'import-edit': async () => { await fill('cmtest-imp'); await shot('import'); await f.click('#create-vm-edit'); await dialogGone(f, 300000); await f.locator(id('cmtest-imp') + '-run').waitFor({ timeout: 20000 }); await shot('imported') },
    'import-runs': async () => { await f.click(id('cmtest-imp') + '-run'); await f.locator(id('cmtest-imp') + '-shutdown-button:not([disabled])').waitFor({ timeout: 120000 }) },
    'force-off-delete': async () => { await remove(page, f, 'cmtest-imp'); await shot('list2') },
});
