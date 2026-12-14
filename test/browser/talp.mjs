// A virtual machine cmtest-alp from a small image that is downloaded, and its details.
// Needs CMTEST_IMAGE_URL (see vmlib.mjs).  talp2.mjs and tdev.mjs go on with the machine, and talp2.mjs deletes it.
import { start, steps } from './lib.mjs';
import { need, sshKey, dialogGone, state } from './vmlib.mjs';
const URL = need('CMTEST_IMAGE_URL');
const t = await start();
const { f, shot } = t;
const n = 'cmtest-alp'; const K = `#machine-${n}-system`;
await steps(t, 'alp', {
    create: async () => {
        await f.click('#create-new-vm'); await f.fill('#vm-name', n); await f.fill('#vm-source', URL);
        await f.fill('#vm-disk', '4'); await f.fill('#vm-memory', '1');
        if (sshKey) await f.fill('#vm-ssh-keys', sshKey);
        await f.click('#create-vm-run'); await dialogGone(f, 300000);
        await state(f, n, 'Running', 120000);
    },
    look: async () => {
        await f.click(K + '-name');
        // a guest boots slowly on the nested virtualisation of CI runners
        await f.locator(K + '-addresses').waitFor({ timeout: 240000 });
        await shot('alp-top');
        await f.locator(K + '-networks').scrollIntoViewIfNeeded();
        await shot('alp-net');
        return 'networks: ' + await f.locator(K + '-networks').innerText();
    },
});
