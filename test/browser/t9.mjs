// The serial console and a clone of a virtual machine.  Needs a virtual machine cmtest-vm that is shut off,
// with the 3 vCPUs and 1.5 GiB of memory that t8.mjs gives it.
// The waits of fixed length are for the guest: the page cannot tell when it has booted, or taken in what was typed.
import { start, steps } from './lib.mjs';
import { remove } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const V = '#machine-cmtest-vm-system'; const K = '#machine-cmtest-copy-system';
const up = () => f.locator(V + '-shutdown-button:not([disabled])').waitFor({ timeout: 120000 });
const off = async () => { await f.click(V + '-shutdown-button'); await f.click(V + '-off-confirm'); await f.locator(V + '-run:not([disabled])').waitFor({ timeout: 120000 }); await page.waitForTimeout(2000) };
await steps(t, 't9', {
    open: async () => { await f.click(V + '-name'); await f.locator(V + '-cpu', { hasText: 'vCPU' }).waitFor({ timeout: 10000 }) },
    run: async () => { await f.click(V + '-run'); await up(); await page.waitForTimeout(30000) },
    serial: async () => { await f.click(V + '-consoles-serial'); await f.locator('.xterm').waitFor({ timeout: 10000 }); await page.waitForTimeout(1000); await f.locator('.xterm').click(); await page.keyboard.press('Enter'); await page.waitForTimeout(1500); await page.keyboard.type('hello-serial', { delay: 50 }); await page.waitForTimeout(1500); await shot('serial') },
    off,
    'clone-keeps-settings': async () => { await f.click(V + '-action-kebab'); await f.click(V + '-clone'); await f.fill('#machine-clone-name', 'cmtest-copy'); await f.click('#machine-clone-confirm'); await f.locator('#machine-clone-dialog').waitFor({ state: 'detached', timeout: 300000 }); await f.click('.machines-listing-breadcrumb a'); await f.click(K + '-name'); await f.locator(K + '-cpu', { hasText: '3 vCPUs' }).waitFor({ timeout: 10000 }); await f.locator(K + '-memory-count', { hasText: '1.5' }).waitFor({ timeout: 10000 }) },
    'clone-runs': async () => { await f.click(K + '-run'); await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: 120000 }); await f.locator('.vm-console-vnc canvas').first().waitFor({ timeout: 20000 }) },
    'delete-clone': async () => { await remove(page, f, 'cmtest-copy') },
});
