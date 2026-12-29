// A virtual machine cmtest-fed from an image with the name of a cloud image of Fedora, and signed checksums next to it.
// just vm-check makes a release 99 for this, with a key of its own, and serves it on the test host.
// Steps (CMTEST_STEPS): hint nokey wrong create delete
import { start, steps } from './lib.mjs';
import { D, dialogGone, id, remove } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-fed';
const url = (variant, release = 99) => `https://localhost:8443/Fedora-Cloud-Base-${variant}-${release}-1.1.x86_64.qcow2`;

const fill = async source => {
    await f.click('#create-new-vm');
    await f.fill('#vm-name', n);
    await f.fill('#vm-source', source);
    await f.selectOption('#vm-verify', 'signature');
};
const cancel = async () => {
    await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
    await dialogGone(f, 10000);
};
const refused = async (source, text) => {
    await fill(source);
    await f.click('#create-vm-edit');
    await f.locator(D + ' .pf-m-danger.pf-v6-c-alert', { hasText: text }).waitFor({ timeout: 120000 });
    await shot('fedora-refused');
    await cancel();
};

await steps(t, 'fedora', {
    hint: async () => {
        await fill(url('Generic'));
        await f.locator('#vm-verify-help', { hasText: 'Checked with the host\'s key' }).waitFor({ timeout: 5000 });
        await f.selectOption('#vm-verify', 'checksum');
        await f.locator('#vm-verify-help', { hasText: 'Choose "Signature"' }).waitFor({ timeout: 5000 });
        await cancel();
    },
    nokey: () => refused(url('Generic', 98), 'does not have the key of Fedora 98'),
    wrong: () => refused(url('Wrong'), 'does not match expected checksum'),
    create: async () => {
        await fill(url('Generic'));
        await f.click('#create-vm-edit');
        await dialogGone(f, 300000);
        await f.locator(id(n) + '-run').waitFor({ timeout: 20000 });
    },
    delete: () => remove(page, f, n),
});
