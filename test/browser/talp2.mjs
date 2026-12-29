// Serial console, reboot, shut down and delete of the virtual machine cmtest-alp that talp.mjs makes
import { start, steps } from './lib.mjs';
import { state, GUEST } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-alp'; const K = `#machine-${n}-system`;
await f.click(K + '-name');
await steps(t, 'alp2', {
    // the guest takes a moment to answer on its console; the terminal draws on a canvas, so a test
    // cannot read what it shows, only look at it
    serial: async () => { await f.getByRole('button', { name: 'Serial', exact: true }).click(); await f.locator('.xterm').waitFor({ timeout: 10000 }); await page.waitForTimeout(3000); await page.keyboard.press('Enter'); await page.waitForTimeout(3000); await shot('alp-serial') },
    // the guest shuts down first, and the page finds its way back to it
    reboot: async () => {
        await f.click(K + '-action-kebab'); await f.click(K + '-reboot'); await f.click(K + '-reboot-confirm');
        await f.locator(K + '-shutdown-button[disabled]').waitFor({ timeout: 10000 });
        await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: GUEST });
        await page.waitForTimeout(30000);
        if (await f.getByText('could not be rebooted').count()) throw new Error('it could not be rebooted');
        await shot('alp-reboot');
    },
    'shut-down': async () => { await f.click(K + '-shutdown-button'); await f.click(K + '-off-confirm'); await f.locator(K + '-run:not([disabled])').waitFor({ timeout: GUEST }); await shot('alp-off') },
    // once the page has taken in that the machine is off
    delete: async () => { await state(f, n, 'Off', 30000); await f.click(K + '-action-kebab'); await f.click(K + '-delete'); await f.click(K + '-delete-delete-confirm'); await f.locator('#import-existing-vm').waitFor({ timeout: 60000 }); await f.locator(K + '-state').waitFor({ state: 'detached', timeout: 30000 }) },
});
