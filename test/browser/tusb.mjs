// One of two equal USB sticks of the test host for the virtual machine cmtest-fu, which tfirst.mjs makes.
// just vm-check unplugs them and plugs them in, and looks who has them.
// Steps (CMTEST_STEPS): add restart remove
import { start, steps } from './lib.mjs';
import { id, later, restart, GUEST } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-fu'; const K = id(n); const PORT = '2-2';
const gone = dialog => f.locator(dialog).waitFor({ state: 'detached', timeout: 30000 });
await f.click(K + '-name');
await steps(t, 'usb', {
    add: async () => {
        await f.click(K + '-usb-add');
        await f.selectOption('#vm-usb-device', PORT);
        await f.locator('#vm-usb-help', { hasText: 'only gets the one in this port' }).waitFor({ timeout: 5000 });
        await shot('usb-add');
        await f.click('#vm-add-usb-dialog-apply');
        await gone('#vm-add-usb-dialog');
        await later(f);
        await f.locator(K + '-usb-0-name', { hasText: 'QEMU' }).waitFor({ timeout: 15000 });
        await f.locator(K + '-usb').scrollIntoViewIfNeeded();
        await shot('usb');
        return await f.locator(K + '-usb').innerText();
    },
    // the page still says that it is needed, and no longer once it was done
    restart: async () => {
        await f.locator('#vm-restart-pending').waitFor({ timeout: 15000 });
        await shot('usb-pending');
        await restart(page, f, n);
        await gone('#vm-restart-pending');
    },
    remove: async () => {
        await f.click(K + '-usb-0-remove');
        await f.click('#vm-remove-usb-dialog-apply');
        await gone('#vm-remove-usb-dialog');
        await f.click('#restart-dialog-now');
        await f.locator(K + '-usb-0-name').waitFor({ state: 'detached', timeout: 15000 });
        await f.locator(K + '-shutdown-button[disabled]').waitFor({ timeout: 10000 });
        await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: GUEST });
    },
});
