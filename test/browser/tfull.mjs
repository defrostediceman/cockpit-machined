// The virtual machine cmtest-full, whose disk is on a file system of the host without any space left.
// Steps (CMTEST_STEPS): stopped, and resume once there is space again
import { start, steps } from './lib.mjs';
import { id, state, GUEST } from './vmlib.mjs';
const t = await start();
const { f, shot } = t;
const n = 'cmtest-full';
await steps(t, 'full', {
    stopped: async () => {
        await state(f, n, 'Stopped by disk error', GUEST);
        await shot('full-list');
        await f.click(id(n) + '-name');
        await f.locator('#vm-disk-error').waitFor({ timeout: 15000 });
        await f.locator(id(n) + '-resume-button').waitFor({ timeout: 15000 });
        await shot('full');
    },
    resume: async () => {
        await f.click(id(n) + '-resume-button');
        await state(f, n, 'Running', 30000);
    },
});
