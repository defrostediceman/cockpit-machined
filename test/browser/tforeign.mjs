// The pages on a host where NetworkManager and firewalld still run (the nm test host of test/vm): they
// say so, and work beside them.  What is on the host is checked by just vm-check.
// Steps (CMTEST_STEPS): fw rule clean net route bridge ports vlan bond delete bridgecut image rules alone cut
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
    // NetworkManager is what a new bridge gets here; it takes a port that has a connection already
    bridge: async () => {
        await add('bridge', 'cmtest-br0');
        if (await f.locator('#network-link-dialog-manager').inputValue() != 'NetworkManager')
            throw new Error('a new bridge would not be for NetworkManager');
        // what is ticked for systemd-networkd does not stay behind for NetworkManager
        await f.locator('#network-link-dialog-manager').selectOption('networkd');
        await f.locator('#network-link-dialog-dhcp-server').check();
        await f.locator('#network-link-dialog-manager').selectOption('NetworkManager');
        await f.locator('#network-link-dialog', { hasText: 'VMs can only join bridges that systemd-networkd manages' }).waitFor();
        if (await f.locator('#network-link-dialog-dhcp-server, #network-link-dialog-vlan-aware').count() > 0)
            throw new Error('the dialog offers what NetworkManager does not do here');
        await f.locator('#network-link-dialog-addresses').fill('172.31.251.1/24, fd00:cafe:1::1/64');
        await f.locator('#network-link-dialog-gateway').fill('172.31.251.254, fd00:cafe:1::fe');
        // a pattern is not for NetworkManager, and nothing is made then
        await f.locator('#network-link-dialog-ports').fill('cmtest-p*');
        await f.locator('#network-link-dialog-apply').click();
        await f.locator('#network-link-dialog').getByText('full name of each port').waitFor({ timeout: 20000 });
        await f.locator('#network-link-dialog-ports').fill('cmtest-p0');
        await shot('foreign-bridge');
        await apply('permanent');
        await row('network-managed', 'cmtest-br0').waitFor({ timeout: 20000 });
        return 'bridge added';
    },
    ports: async () => {
        await editLink('network-managed', 'cmtest-br0');
        if (await f.locator('#network-link-dialog-ports').inputValue() != 'cmtest-p0')
            throw new Error('the port is not shown');
        if (await f.locator('#network-link-dialog-gateway').inputValue() != '172.31.251.254, fd00:cafe:1::fe')
            throw new Error('the gateways are not shown');
        await f.locator('#network-link-dialog-ports').fill('cmtest-p1');
        await apply('permanent');
        return 'another port';
    },
    vlan: async () => {
        await add('vlan', 'cmtest-v10');
        await f.locator('#network-link-dialog-parent').selectOption('cmtest-br0');
        await f.locator('#network-link-dialog-vlan-id').fill('10');
        await f.locator('#network-link-dialog-addresses').fill('172.31.240.1/24');
        await apply('transient');
        await row('network-managed', 'cmtest-v10').waitFor({ timeout: 20000 });
        // the bridge below it cannot go first
        await remove('cmtest-br0');
        await f.locator('#network-remove-dialog').getByText('Delete them first').waitFor({ timeout: 20000 });
        await cancel();
        return 'VLAN added';
    },
    bond: async () => {
        await add('bond', 'cmtest-bd0');
        await f.locator('#network-link-dialog-method').selectOption('none');
        await f.locator('#network-link-dialog-ports').fill('cmtest-p0');
        await apply('transient');
        await row('network-managed', 'cmtest-bd0').waitFor({ timeout: 20000 });
        return 'bond added';
    },
    delete: async () => {
        for (const name of ['cmtest-v10', 'cmtest-bd0', 'cmtest-br0']) {
            await remove(name);
            await f.locator('#network-remove-dialog').waitFor({ state: 'detached', timeout: 60000 });
            await f.locator(`tr[data-row-name="${name}"]`).waitFor({ state: 'detached', timeout: 20000 });
        }
        return 'deleted';
    },
    // a bridge that takes the interface of this page and has no address: NetworkManager undoes it
    bridgecut: async () => {
        await add('bridge', 'cmtest-br1');
        await f.locator('#network-link-dialog-method').selectOption('none');
        await f.locator('#network-link-dialog-ports').fill('enp0s2');
        await f.locator('#network-link-dialog-ports-addresses').waitFor({ timeout: 5000 });
        await f.locator('#network-link-dialog-keep-permanent').check();
        await shot('foreign-bridgecut');
        await f.locator('#network-link-dialog-apply').click();
        await page.waitForTimeout(8000);
        return 'cut';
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
        await f.locator('.network-link-nm').getByText('Not saved permanently').waitFor({ timeout: 20000 });
        return 'image connection changed until the next boot';
    },
    // rules of policy routing are shown, not changed
    rules: async () => {
        await open('machined/network');
        await f.locator('#network-rules tbody').getByText('203.0.113.0/24').waitFor({ timeout: 20000 });
        await shot('foreign-rules');
        return (await f.locator('#network-rules').innerText()).slice(0, 300);
    },
    // without systemd-networkd: the interfaces come from the kernel, and only its files are not offered
    alone: async () => {
        await open('machined/network');
        await row('network-managed', 'enp0s2').waitFor({ timeout: 20000 });
        if (await f.locator('#network-add-file').count() > 0)
            throw new Error('files are offered without systemd-networkd');
        await f.locator('#network-add-bridge:not([disabled])').click();
        await f.locator('#network-link-dialog-ports[placeholder=enp1s0]').waitFor({ timeout: 20000 });
        if (await f.locator('#network-link-dialog-manager').count() > 0)
            throw new Error('there is a choice of managers with only one');
        await cancel();
        await row('network-unmanaged', 'cmtest-va0').waitFor({ timeout: 20000 });
        await shot('foreign-alone');
        // a new VM does not get a tap interface that nothing sets up
        await open('machined');
        await f.locator('#create-new-vm:not([disabled])').click();
        await f.locator('#vm-network option:checked[value=user]').waitFor({ state: 'attached', timeout: 20000 });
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

async function add(kind, name) {
    await open('machined/network');
    await f.locator(`#network-add-${kind}:not([disabled])`).click();
    await f.locator('#network-link-dialog-name').fill(name);
}

async function apply(keep) {
    await f.locator('#network-link-dialog-keep-' + keep).check();
    await f.locator('#network-link-dialog-apply').click();
    await f.locator('.pf-v6-c-modal-box').waitFor({ state: 'detached', timeout: 60000 });
}

async function remove(name) {
    await open('machined/network');
    const r = row('network-managed', name);
    await r.waitFor({ timeout: 20000 });
    const button = f.locator(`#network-${name}-remove`);
    if (!await button.isVisible())
        await r.locator('.pf-v6-c-table__toggle button').click();
    await button.click();
    await f.locator('#network-remove-dialog-apply:not([disabled])').click();
}

async function cancel() {
    await f.locator('.pf-v6-c-modal-box').getByRole('button', { name: 'Cancel' }).click();
    await f.locator('.pf-v6-c-modal-box').waitFor({ state: 'detached', timeout: 20000 });
}
