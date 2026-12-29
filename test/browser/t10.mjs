// A virtual machine that boots an installer from an ISO.  Needs CMTEST_ISO (see vmlib.mjs).
import { start, steps } from './lib.mjs';
import { D, later, need, pick, remove } from './vmlib.mjs';
const ISO = need('CMTEST_ISO');
const t = await start();
const { page, f, shot } = t;
const K = '#machine-cmtest-ui-system';
await steps(t, 't10', {
    dialog: async () => { await f.click('#create-new-vm'); await f.fill('#vm-name', 'cmtest-ui'); await f.selectOption('#vm-type', 'iso'); await f.fill('#vm-memory', '3'); await f.click('#create-vm-run'); await f.getByText('Choose an ISO image.').waitFor({ timeout: 10000 }) },
    'create-run': async () => { await f.selectOption('#vm-type', 'url'); await f.selectOption('#vm-type', 'iso'); await pick(f, ISO); await shot('iso'); await f.click('#create-vm-run'); await f.locator(D).waitFor({ state: 'detached', timeout: 30000 }); await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: 60000 }) },
    // the installer takes its time to get to its first screen, and the page cannot tell when it has
    installer: async () => { await f.click(K + '-name'); await f.locator('.vm-console-vnc canvas').first().waitFor({ timeout: 20000 }); await f.locator(K + '-cdrom-path', { hasText: ISO.split('/').pop() }).waitFor({ timeout: 5000 }); await page.waitForTimeout(15000); await shot('installer') },
    eject: async () => { await f.locator(K + '-eject').scrollIntoViewIfNeeded(); await shot('disks'); await f.click(K + '-eject'); await f.click('#vm-eject-dialog-apply'); await later(f); await f.locator(K + '-cdrom-path').waitFor({ state: 'detached', timeout: 15000 }) },
    'force-off-delete': async () => { await remove(page, f, 'cmtest-ui') },
});
