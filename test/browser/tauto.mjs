// Switch the start at boot of machines on or off.
// Steps (CMTEST_STEPS): on, off.  CMTEST_MACHINES names the machines, cmtest-vm and cmtest-ct without it.
import { start, steps } from './lib.mjs';
const t = await start();
const { f, shot } = t;
const machines = (process.env.CMTEST_MACHINES || 'cmtest-vm cmtest-ct').trim().split(/\s+/);
const set = want => async () => {
    for (const n of machines) {
        const K = `#machine-${n}-system`;
        await f.click(K + '-name');
        const sw = f.locator(K + '-autostart-switch');
        await sw.waitFor({ state: 'attached', timeout: 20000 });
        if (await sw.isChecked() != want) await f.locator(`label[for="${K.slice(1)}-autostart-switch"]`).click();
        await f.locator(K + '-autostart-switch' + (want ? ':checked' : ':not(:checked)')).waitFor({ state: 'attached', timeout: 15000 });
        await shot(`auto-${n}`);
        await f.click('.machines-listing-breadcrumb a');
    }
};
await steps(t, 'auto', { on: set(true), off: set(false) }, 'on');
