// Disks and network of the virtual machine cmtest-alp that talp.mjs makes.
// Steps (CMTEST_STEPS): off adddisk addbad rmdisk netuser nettap run shot
import { start, steps } from './lib.mjs';
import { GUEST } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-alp'; const K = `#machine-${n}-system`;
const gone = d => f.locator(d).waitFor({ state: 'detached', timeout: 30000 });
await f.click(K + '-name');
await steps(t, 'dev', {
    off: async () => { await f.click(K + '-shutdown-button'); await f.click(K + '-off-confirm'); await f.locator(K + '-run:not([disabled])').waitFor({ timeout: GUEST }); await page.waitForTimeout(2000) },
    run: async () => { await f.click(K + '-run'); await f.locator(K + '-shutdown-button:not([disabled])').waitFor({ timeout: GUEST }) },
    adddisk: async () => { await f.click(K + '-disks-adddisk'); await f.fill('#vm-disk-size', '1'); await f.click('#vm-add-disk-dialog-apply'); await gone('#vm-add-disk-dialog'); await f.locator(K + '-disk-0-path').waitFor({ timeout: 10000 }); return await f.locator(K + '-disks').innerText() },
    // a path that is not there offers nothing to pick
    addbad: async () => { await f.click(K + '-disks-adddisk'); await f.click('#vm-disk-existing'); await f.locator('#vm-add-disk-dialog input[type=text], #vm-add-disk-dialog [role=combobox]').first().fill('/nonexistent/x.raw'); await page.waitForTimeout(1500); await page.keyboard.press('Escape').catch(() => {}); await shot('dev-addbad'); if (await f.locator('#vm-add-disk-dialog').count()) await f.locator('#vm-add-disk-dialog').getByRole('button', { name: 'Cancel' }).click(); },
    rmdisk: async () => { await f.click(K + '-disk-0-remove'); await f.locator('#vm-remove-disk-delete').check(); await f.click('#vm-remove-disk-dialog-apply'); await gone('#vm-remove-disk-dialog'); await f.locator(K + '-disk-0-path').waitFor({ state: 'detached', timeout: 10000 }) },
    netuser: async () => { await f.click(K + '-network-edit'); await f.click('#vm-network-user'); await f.click('#vm-network-dialog-apply'); await gone('#vm-network-dialog'); await f.locator(K + '-network-type', { hasText: 'User mode' }).waitFor({ timeout: 15000 }); return await f.locator(K + '-network-type').innerText() },
    nettap: async () => { await f.click(K + '-network-edit'); await f.click('#vm-network-tap'); await f.click('#vm-network-dialog-apply'); await gone('#vm-network-dialog'); await f.locator(K + '-network-type', { hasText: 'Tap interface' }).waitFor({ timeout: 15000 }); return await f.locator(K + '-network-type').innerText() },
    netbridge: async () => { await f.click(K + '-network-edit'); await f.click('#vm-network-bridge'); await f.selectOption('#vm-network-bridge-name', 'cmtest-vmbr'); await f.click('#vm-network-dialog-apply'); await gone('#vm-network-dialog'); await f.locator(K + '-network-type', { hasText: 'Bridge cmtest-vmbr' }).waitFor({ timeout: 10000 }) },
    // the IPv4 address that the DHCP server on the host gave the guest shows, once it has one
    lease: async () => { const nets = f.locator(K + '-networks'); await nets.scrollIntoViewIfNeeded(); await f.locator(K + '-networks', { hasText: /\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/ }).waitFor({ timeout: GUEST }); await shot('dev'); return await nets.innerText() },
    shot: async () => { await f.locator(K + '-networks').scrollIntoViewIfNeeded(); await shot('dev'); return await f.locator(K + '-networks').innerText() },
}, 'off adddisk addbad rmdisk netuser nettap netbridge run lease');
