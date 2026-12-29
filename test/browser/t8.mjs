// Settings and consoles of a virtual machine.  Needs a virtual machine cmtest-vm that runs.
// The waits of fixed length are for the guest: the page cannot tell when it has booted, or taken in what was typed.
import { start, steps } from './lib.mjs';
import { later } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const V = '#machine-cmtest-vm-system';
const up = () => f.locator(V + '-shutdown-button:not([disabled])').waitFor({ timeout: 120000 });
const off = async () => { await f.click(V + '-shutdown-button'); await f.click(V + '-off-confirm'); await f.locator(V + '-run:not([disabled])').waitFor({ timeout: 120000 }); await page.waitForTimeout(2000) };
const edit = async (w, v) => { await f.click(`${V}-${w}-edit`); await f.fill('#vm-resource-value', v); await f.click('#vm-resource-dialog-apply'); await f.locator('#vm-resource-dialog').waitFor({ state: 'detached', timeout: 20000 }) };
await steps(t, 't8', {
    open: async () => { await f.click(V + '-name'); await f.locator(V + '-cpu', { hasText: 'vCPU' }).waitFor({ timeout: 10000 }) },
    'shut-down': off,
    'edit-off': async () => { await edit('memory', '1.5'); await edit('cpu', '2'); await f.locator(V + '-cpu', { hasText: '2 vCPUs' }).waitFor({ timeout: 10000 }); await f.locator(V + '-memory-count', { hasText: '1.5' }).waitFor({ timeout: 10000 }) },
    'invalid-value': async () => { await f.click(V + '-cpu-edit'); await f.fill('#vm-resource-value', '0'); if (!await f.locator('#vm-resource-dialog-apply').isDisabled()) throw new Error('not refused'); await f.getByRole('button', { name: 'Cancel' }).click() },
    'run-vnc': async () => { await f.click(V + '-run'); await up(); await f.locator('.vm-console-vnc canvas').first().waitFor({ timeout: 30000 }); await page.waitForTimeout(30000); await shot('vnc') },
    'type-vnc': async () => { await f.locator('.vm-console-vnc canvas').last().click(); await page.keyboard.type('hello-vnc', { delay: 80 }); await page.waitForTimeout(1500); await shot('vnc2') },
    serial: async () => { await f.click(V + '-consoles-serial'); await f.locator('.xterm').waitFor({ timeout: 10000 }); await page.waitForTimeout(1000); await f.locator('.xterm').click(); await page.keyboard.press('Enter'); await page.waitForTimeout(1500); await page.keyboard.type('hello-serial', { delay: 50 }); await page.waitForTimeout(1500); await shot('serial') },
    graphical: async () => { await f.click(V + '-consoles-graphical'); await f.locator('.vm-console-vnc canvas').first().waitFor({ timeout: 10000 }); await page.waitForTimeout(1500); if (await f.getByText('Disconnected').count()) throw new Error('disconnected'); },
    'edit-running': async () => { await edit('cpu', '3'); await later(f); await f.locator(V + '-cpu-pending', { hasText: '3 vCPUs' }).waitFor({ timeout: 10000 }); return f.locator(V + '-cpu').innerText() },
    reboot: async () => { await f.click(V + '-action-kebab'); await f.click(V + '-reboot'); await f.click(V + '-reboot-confirm'); await page.waitForTimeout(25000); if (await f.getByText('Disconnected').count()) throw new Error('disconnected'); },
    'shut-down-again': off,
});
