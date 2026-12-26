// Secure Boot of the virtual machine cmtest-fu that tfirst.mjs makes.  Its image is not signed, so it only starts without.
// just vm-check looks whether it does.
// Steps (CMTEST_STEPS): on off
import { start, steps } from './lib.mjs';
import { id, state } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-fu'; const K = id(n); const D = '#vm-secure-boot-dialog';
const set = async (on, text) => {
    // its firmware does not listen to the power button
    await f.click(K + '-action-kebab'); await f.click(K + '-forceOff'); await f.click(K + '-forceOff-confirm');
    await f.locator(K + '-run:not([disabled])').waitFor({ timeout: 60000 });
    await page.waitForTimeout(3000);
    await f.click(K + '-firmware-edit');
    await f.locator('#vm-secure-boot').setChecked(on);
    await shot('secboot-' + (on ? 'on' : 'off'));
    await f.click(D + '-apply');
    await f.locator(D).waitFor({ state: 'detached', timeout: 30000 });
    await f.locator(K + '-firmware', { hasText: text }).waitFor({ timeout: 15000 });
    await f.click(K + '-run');
    await state(f, n, 'Running', 120000);
};
await f.click(K + '-name');
await steps(t, 'secboot', {
    on: () => set(true, 'Secure Boot'),
    off: async () => { await page.waitForTimeout(3000); await shot('secboot-refused'); await set(false, /^UEFI\s*edit$/) },
}, 'on off');
