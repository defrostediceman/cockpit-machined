// New virtual machines: from an image that is downloaded, and from one that is on the host.
// Needs CMTEST_IMAGE_URL and CMTEST_IMAGE (see vmlib.mjs).  Leaves cmtest-new running and cmtest-imp shut off; t7.mjs deletes them.
import { start, steps } from './lib.mjs';
import { D, id, need, sshKey, state, dialogGone, pick } from './vmlib.mjs';
const URL = need('CMTEST_IMAGE_URL'); const IMAGE = need('CMTEST_IMAGE');
const t = await start();
const { f, shot } = t;
const cancel = () => f.locator(D).getByRole('button', { name: 'Cancel' }).click();
await steps(t, 't5', {
    validation: async () => { await f.click('#create-new-vm'); await f.click('#create-vm-run'); await f.getByText('Name must not be empty').waitFor({ timeout: 5000 }); await f.getByText('Enter the http or https').waitFor({ timeout: 5000 }); await shot('create') },
    'bad-url': async () => { await f.fill('#vm-name', 'cmtest-bad'); await f.fill('#vm-source', URL.replace(/[^/]*$/, 'cmtest-nope.qcow2')); await f.click('#create-vm-run'); await f.locator(D + ' .pf-m-danger.pf-v6-c-alert').waitFor({ timeout: 60000 }); return await f.locator(D + ' .pf-v6-c-alert').innerText() },
    // cancelled once the download is under way
    'cancel-download': async () => { await f.fill('#vm-name', 'cmtest-can'); await f.fill('#vm-source', URL); await f.click('#create-vm-run'); await f.locator('#create-vm-run[disabled]').waitFor({ timeout: 10000 }); await cancel(); await dialogGone(f, 30000) },
    'create-run': async () => {
        await f.click('#create-new-vm');
        await f.fill('#vm-name', 'cmtest-new');
        await f.fill('#vm-source', URL);
        await f.fill('#vm-disk', '12');
        await f.fill('#vm-memory', '1');
        if (sshKey) await f.fill('#vm-ssh-keys', sshKey);
        await f.click('#create-vm-run');
        await f.locator('#create-vm-run[disabled]').waitFor({ timeout: 10000 });
        await shot('creating');
        await dialogGone(f, 300000);
        await state(f, 'cmtest-new', 'Running', 120000);
    },
    'import-edit': async () => {
        await f.click('#import-existing-vm');
        await f.fill('#vm-name', 'cmtest-imp');
        await pick(f, IMAGE);
        await shot('import');
        await f.click('#create-vm-edit');
        await dialogGone(f, 300000);
        await f.locator(id('cmtest-imp') + '-run').waitFor({ timeout: 20000 });
        await shot('imported');
    },
});
