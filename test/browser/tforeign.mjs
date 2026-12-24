// The pages on a host where NetworkManager and firewalld still run (the nm test host of test/vm): they
// say so, and work beside them.  What is on the host is checked by just vm-check.
// Steps (CMTEST_STEPS): fw rule clean net route image rules alone cut
import { start, steps } from './lib.mjs';
import { clean, wizard } from './fwlib.mjs';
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
        await f.locator('#firewall-add-rule:not([disabled])').waitFor({ timeout: 20000 });
        await f.locator('#firewall-firewalld').waitFor({ timeout: 20000 });
        await f.locator('#firewall-tables tbody').getByText('firewalld', { exact: true }).first().waitFor({ timeout: 20000 });
        await shot('foreign-fw');
        return (await f.locator('#app').innerText()).slice(0, 500);
    },
    // a rule until the next boot for the throwaway interface that just vm-check made
    rule: async () => {
        await f.locator('#firewall-add-rule:not([disabled])').waitFor({ timeout: 20000 });
        return await wizard(f, { from: ['interface', 'cmtest-va0'], services: 'ssh' });
    },
    clean: async () => {
        await clean(f);
        return 'no rules of the tests';
    },
    // an interface of NetworkManager: it is listed as managed, and the dialog changes it with NetworkManager
    net: async () => {
        await editLink('network-managed', 'enp0s2');
        await f.locator('#network-link-dialog-nm', { hasText: 'Wired connection 1' }).waitFor({ timeout: 20000 });
        // no DHCP server or NAT: that is for networkd
        if (await f.locator('#network-link-dialog-dhcp-server').count() > 0)
            throw new Error('the dialog offers a DHCP server for an interface of NetworkManager');
        await shot('foreign-net');
        await cancel();
        await row('network-managed', 'enp0s2').getByRole('tab', { name: 'Routes' }).click();
        await f.locator('.network-link-routes tbody').getByText('10.0.2.2').first().waitFor({ timeout: 20000 });
        return 'with NetworkManager';
    },
    // a route with a metric until the next boot, through NetworkManager
    route: async () => {
        await editLink('network-managed', 'enp0s2');
        await f.locator('#network-link-dialog-routes').fill('10.123.0.0/16 via 10.0.2.2 metric 50');
        await f.locator('#network-link-dialog-keep-transient').check();
        await f.locator('#network-link-dialog-apply').click();
        await f.locator('.pf-v6-c-modal-box').waitFor({ state: 'detached', timeout: 60000 });
        await row('network-managed', 'enp0s2').getByRole('tab', { name: 'Routes' }).click();
        await f.locator('.network-link-routes tbody').getByText('10.123.0.0/16').first().waitFor({ timeout: 20000 });
        await shot('foreign-route');
        return 'route added';
    },
    // a connection that comes with the image (/usr/lib): a lasting change is warned about, one until the next boot is not
    image: async () => {
        await editLink('network-managed', 'cmtest-nm0');
        await f.locator('#network-link-dialog-nm', { hasText: '/usr/lib/NetworkManager' }).waitFor({ timeout: 20000 });
        await f.locator('#network-link-dialog-keep-permanent').check();
        await f.locator('#network-link-dialog-nm-image').waitFor({ timeout: 20000 });
        await shot('foreign-image');
        await f.locator('#network-link-dialog-keep-transient').check();
        await f.locator('#network-link-dialog-nm-image').waitFor({ state: 'detached', timeout: 20000 });
        await f.locator('#network-link-dialog-routes').fill('10.124.0.0/16 via 10.99.0.1 table 112');
        await f.locator('#network-link-dialog-apply').click();
        await f.locator('.pf-v6-c-modal-box').waitFor({ state: 'detached', timeout: 60000 });
        await row('network-managed', 'cmtest-nm0').getByRole('tab', { name: 'Configuration' }).click();
        await f.locator('.network-link-nm').getByText('changed until the next boot').waitFor({ timeout: 20000 });
        return 'image connection changed until the next boot';
    },
    // rules of policy routing are shown, not changed
    rules: async () => {
        await open('machined/network');
        await f.locator('#network-rules tbody').getByText('203.0.113.0/24').waitFor({ timeout: 20000 });
        await shot('foreign-rules');
        return (await f.locator('#network-rules').innerText()).slice(0, 300);
    },
    // without systemd-networkd: the interfaces come from the kernel, and nothing is offered for networkd
    alone: async () => {
        await open('machined/network');
        await row('network-managed', 'enp0s2').waitFor({ timeout: 20000 });
        if (await f.locator('#network-add-bridge').count() > 0)
            throw new Error('bridges are offered without systemd-networkd');
        await row('network-unmanaged', 'cmtest-va0').waitFor({ timeout: 20000 });
        await shot('foreign-alone');
        return 'listed without networkd';
    },
    // a change that cuts this page off: NetworkManager undoes it
    cut: async () => {
        await editLink('network-managed', 'enp0s2');
        await f.locator('#network-link-dialog-method').selectOption('none');
        await f.locator('#network-link-dialog-keep-transient').check();
        await f.locator('#network-link-dialog-apply').click();
        await shot('foreign-cut');
        return 'cut';
    },
}, 'fw rule clean net');

function row(card, name) {
    return f.locator(`#${card} tbody:has(tr[data-row-name="${name}"])`);
}

async function editLink(card, name) {
    await open('machined/network');
    const r = row(card, name);
    await r.waitFor({ timeout: 20000 });
    const edit = f.locator(`#network-${name}-edit`);
    if (!await edit.isVisible())
        await r.locator('.pf-v6-c-table__toggle button').click();
    await edit.click();
    await f.locator('#network-link-dialog-routes, #network-link-dialog-blocked').first()
            .waitFor({ timeout: 20000 });
}

async function cancel() {
    await f.locator('.pf-v6-c-modal-box').getByRole('button', { name: 'Cancel' }).click();
    await f.locator('.pf-v6-c-modal-box').waitFor({ state: 'detached', timeout: 20000 });
}
