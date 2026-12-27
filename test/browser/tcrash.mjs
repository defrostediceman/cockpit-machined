// The virtual machine cmtest-ord1 starts again after a crash, and disks that are in use are refused.
// just vm-check makes it and cmtest-ord2, kills its QEMU, and mounts and unmounts /var/tmp/cmtest-used.img.
// Steps (CMTEST_STEPS): on force used disk
import { onHost, start, steps } from './lib.mjs';
import { id, state } from './vmlib.mjs';
const t = await start();
const { f, shot } = t;
const D = '#vm-add-disk-dialog'; const FIRST = 'cmtest-ord1'; const SECOND = 'cmtest-ord2'; const IMAGE = '/var/tmp/cmtest-used.img';
const K = id(FIRST);
const gone = () => f.locator(D).waitFor({ state: 'detached', timeout: 30000 });
const add = async (n, path) => {
    await f.click(id(n) + '-disks-adddisk');
    await f.click('#vm-disk-existing');
    await f.locator(D + ' .pf-v6-c-text-input-group__text-input, ' + D + ' [role=combobox]').first().fill(path);
    await f.locator('[role=option]:not([disabled])', { hasText: new RegExp(`^${path}$`) }).click({ timeout: 15000 });
    await f.click(D + '-apply');
};
const refused = async (n, path, reason) => {
    await add(n, path);
    await f.locator(D + ' .pf-v6-c-alert', { hasText: reason }).waitFor({ timeout: 15000 });
    await shot('crash-refused');
    await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
    await gone();
};
await steps(t, 'crash', {
    on: async () => {
        await f.click(K + '-name');
        await f.locator(K + '-restart-switch').click({ force: true });
        await f.locator(K + '-restart-switch:checked').waitFor({ state: 'attached', timeout: 15000 });
        await shot('crash-on');
    },
    // it has to stay off, which just vm-check looks at
    force: async () => {
        await state(f, FIRST, 'Running');
        await f.click(K + '-action-kebab');
        await f.click(K + '-forceOff');
        await f.click(K + '-forceOff-confirm');
        await f.locator(K + '-run:not([disabled])').waitFor({ timeout: 60000 });
    },
    used: async () => {
        const { out } = await onHost(f, ['losetup', '-nO', 'NAME', '-j', IMAGE]);
        await f.click(K + '-name');
        for (const path of [IMAGE, out.trim()])
            await refused(FIRST, path, `This host uses ${path} or a part of it`);
    },
    disk: async () => {
        await f.click(K + '-name');
        await add(FIRST, IMAGE);
        await gone();
        await f.locator(K + '-disk-0-path', { hasText: IMAGE }).waitFor({ timeout: 15000 });
        await f.click('.machines-listing-breadcrumb a');
        await f.click(id(SECOND) + '-name');
        await refused(SECOND, IMAGE, `The virtual machine ${FIRST} already uses ${IMAGE} or a part of it`);
    },
}, 'on force used disk');
