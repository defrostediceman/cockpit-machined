// The pages on a host where NetworkManager and firewalld still run (the nm test host of test/vm): they
// say so, and work beside them.  What is on the host is checked by just vm-check.
// Steps (CMTEST_STEPS): fw zone clean net
import { start, steps } from './lib.mjs';
import { zone, clean } from './fwlib.mjs';
const t = await start('nftables');
const { page, shot } = t;
let f = t.f;

async function open(path) {
    await page.goto(process.env.CMTEST_URL + '/' + path);
    const el = await page.waitForSelector(`iframe[name="cockpit1:localhost/${path}"]`, { timeout: 20000 });
    f = await el.contentFrame();
    await f.locator('#app > *').first().waitFor({ timeout: 20000 });
}

await steps(t, 'foreign', {
    fw: async () => {
        await f.locator('#firewall-add-zone:not([disabled])').waitFor({ timeout: 20000 });
        await f.locator('#firewall-zones-firewalld').waitFor({ timeout: 20000 });
        await f.locator('#firewall-tables tbody').getByText('firewalld', { exact: true }).first().waitFor({ timeout: 20000 });
        await shot('foreign-fw');
        return (await f.locator('#app').innerText()).slice(0, 500);
    },
    // a zone until the next boot for the throwaway interface that just vm-check made
    zone: async () => {
        await f.locator('#firewall-add-zone:not([disabled])').waitFor({ timeout: 20000 });
        return await zone(f, 'cmtest', { interfaces: 'cmtest-va0', allowed: 'ssh' });
    },
    clean: async () => {
        await clean(f);
        return 'no zones of the tests';
    },
    // an interface of NetworkManager: networkd does not manage it, and the dialog warns before it would
    net: async () => {
        await open('machined/network');
        const r = f.locator('#network-unmanaged tbody:has(tr[data-row-name="enp0s2"])');
        await r.waitFor({ timeout: 20000 });
        const edit = f.locator('#network-enp0s2-edit');
        if (!await edit.isVisible())
            await r.locator('.pf-v6-c-table__toggle button').click();
        await edit.click();
        const alert = f.locator('.network-dialog-alert', { hasText: 'NetworkManager runs on this host' });
        await alert.waitFor({ timeout: 20000 });
        await shot('foreign-net');
        await f.locator('.pf-v6-c-modal-box').getByRole('button', { name: 'Cancel' }).click();
        await f.locator('.pf-v6-c-modal-box').waitFor({ state: 'detached', timeout: 20000 });
        return 'warned';
    },
}, 'fw zone clean net');
