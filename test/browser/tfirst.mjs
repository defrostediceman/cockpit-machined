// A virtual machine cmtest-fu with a first user for cloud-init, from a downloaded image.  Needs CMTEST_IMAGE_URL
// (see vmlib.mjs), and CMTEST_SSH_KEY for the user to log in with.  What the seed holds, and whether the user can log
// in and become root, is checked by just vm-check: "address" writes the IPv4 address of the VM into first-ip.txt.
// Steps (CMTEST_STEPS): refused create address delete, and console for its screen when it does not answer
import fs from 'node:fs';
import { start, steps } from './lib.mjs';
import { D, id, need, dialogGone, remove, sshKey, state, GUEST } from './vmlib.mjs';
const URL = need('CMTEST_IMAGE_URL');
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-fu';

const fill = async () => {
    await f.click('#create-new-vm');
    await f.fill('#vm-name', n);
    await f.fill('#vm-source', URL);
    await f.fill('#vm-memory', '0.5');
};
const problem = text => f.locator(D + ' .pf-m-error', { hasText: text }).waitFor({ timeout: 10000 });

await steps(t, 'first', {
    refused: async () => {
        await fill();
        await f.fill('#vm-user', 'Anna Smith');
        await f.click('#create-vm-edit');
        await problem('Use lowercase letters');
        await f.fill('#vm-user', 'anna');
        await problem('Enter a password.');
        await shot('first-refused');
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await dialogGone(f, 10000);
        return 'refused';
    },
    create: async () => {
        await fill();
        await f.fill('#vm-user', 'anna');
        await f.fill('#vm-password', 'cmtest-pw');
        if (sshKey) await f.fill('#vm-ssh-keys', sshKey);
        await shot('first-create');
        await f.click('#create-vm-run');
        await dialogGone(f, 300000);
        await state(f, n, 'Running', 120000);
        return 'running';
    },
    address: async () => {
        await f.click(id(n) + '-name');
        const nets = f.locator(id(n) + '-networks', { hasText: /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/ });
        await nets.waitFor({ timeout: GUEST });
        // every IPv4 address that the page shows, one to a line
        const address = (await nets.innerText()).match(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g).join('\n');
        fs.writeFileSync('/w/first-ip.txt', address + '\n');
        await f.click('.machines-listing-breadcrumb a');
        return address;
    },
    // what is on its screen, for when it does not answer
    console: async () => {
        await f.click(id(n) + '-name');
        await page.waitForTimeout(5000);
        await shot('first-screen');
    },
    delete: async () => {
        await remove(page, f, n);
        return 'deleted';
    },
}, 'refused create address delete');
