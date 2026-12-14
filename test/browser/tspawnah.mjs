// The consoles of a virtual machine that spawnah runs.  Needs a virtual machine cmtest-sp that runs in a unit
// of its own, with the sockets of spawnah in /run/spawnah/cmtest-sp: "console" and "vnc".
import { start, steps } from './lib.mjs';
const t = await start();
const { page, f, shot } = t;
const V = '#machine-cmtest-sp-system';
await steps(t, 'tspawnah', {
    open: async () => { await f.click(V + '-name'); await f.locator(V + '-consoles-graphical').waitFor({ timeout: 30000 }) },
    graphical: async () => { await f.locator('.vm-console-vnc canvas').first().waitFor({ timeout: 20000 }); await page.waitForTimeout(5000); if (await f.getByText('Disconnected').count()) throw new Error('disconnected'); await shot('spawnah-vnc') },
    serial: async () => { await f.click(V + '-consoles-serial'); await f.locator('.xterm').waitFor({ timeout: 10000 }); await page.waitForTimeout(1000); await f.locator('.xterm').click(); await page.keyboard.press('Enter'); await page.waitForTimeout(2000); await shot('spawnah-serial') },
    'not-view-only': async () => { if (await f.getByText('Console (view only)').count()) throw new Error('view only'); },
    'no-add-vnc': async () => { if (await f.locator(V + '-consoles-add-vnc').count()) throw new Error('offers to add VNC'); },
});
