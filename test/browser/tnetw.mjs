// The networking page: changes to systemd-networkd, with throwaway cmtest-* interfaces only.
// Steps (CMTEST_STEPS): add edit dup vlan bond look perm delmore file delfile delete, and abandon by itself.
// What the host has after them is checked from the host, by just vm-check.
import { start, steps, hostHas } from './lib.mjs';
const t = await start('machined/network');
const { browser, f } = t;
await f.locator('#network-managed').waitFor({ timeout: 20000 });
const BR = 'cmtest-br1';
const row = n => f.locator(`tbody:has(tr[data-row-name="${n}"])`);
const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
const expand = async n => { if (!await row(n).locator('.pf-v6-c-table__expandable-row.pf-m-expanded').count()) await row(n).locator('.pf-v6-c-table__toggle button').click(); };
const shot = name => t.shot('netw-' + name);
const D = '#network-link-dialog';
await steps(t, 'netw', {
    add: async () => {
        await f.click('#network-add-bridge');
        await f.fill(D + '-name', BR);
        await f.fill(D + '-addresses', '172.31.251.1/24');
        await f.check(D + '-dhcp-server');
        await f.fill(D + '-ports', 'cmtest-p*');
        await f.click(D + '-keep-transient');
        await shot('add');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row(BR).waitFor({ timeout: 15000 });
        return await row(BR).locator('tr').first().innerText();
    },
    edit: async () => {
        await expand(BR);
        await f.click(`#network-${BR}-edit`);
        await f.locator(D + '-apply:not([disabled])').waitFor();
        const before = await f.inputValue(D + '-addresses');
        await f.fill(D + '-addresses', '172.31.252.1/24');
        await f.fill(D + '-mtu', '1400');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await f.getByText('172.31.252.1/24').first().waitFor({ timeout: 15000 });
        return 'was ' + before + ' | ' + await row(BR).locator('tr').first().innerText();
    },
    // a VLAN that is kept for good takes along what asks for it on the interface below
    vperm: async () => {
        await expand('cmtest-v10');
        await f.click('#network-cmtest-v10-edit');
        await f.locator(D + '-apply:not([disabled])').waitFor();
        await f.click(D + '-keep-permanent');
        await f.click(D + '-apply');
        await gone(f.locator(D));
    },
    // a bridge that was made until the next boot is kept for good, with all that it needs
    perm: async () => {
        await expand(BR);
        await f.click(`#network-${BR}-edit`);
        await f.locator(D + '-apply:not([disabled])').waitFor();
        await f.click(D + '-keep-permanent');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row(BR).getByRole('tab', { name: 'Configuration' }).click();
        await f.locator('[data-file="/etc/systemd/network/50-cockpit-cmtest-br1.netdev"]').waitFor({ timeout: 15000 });
    },
    // the name of an interface that is there cannot be used again
    dup: async () => {
        await f.click('#network-add-bridge');
        await f.fill(D + '-name', 'enp0s3');
        await f.fill(D + '-addresses', '172.31.254.1/24');
        await f.click(D + '-apply');
        const text = await f.locator(D + ' .pf-m-error').first().innerText();
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        return text;
    },
    // a VLAN on the bridge, a bond, and a route
    vlan: async () => {
        await f.click('#network-add-vlan');
        await f.fill(D + '-name', 'cmtest-v10');
        await f.selectOption(D + '-parent', BR);
        await f.fill(D + '-vlan-id', '10');
        await f.fill(D + '-addresses', '172.31.240.1/24');
        await f.fill(D + '-routes', '172.31.239.0/24 via 172.31.240.2');
        await f.click(D + '-keep-transient');
        await shot('vlan');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row('cmtest-v10').waitFor({ timeout: 15000 });
        return await row('cmtest-v10').locator('tr').first().innerText();
    },
    bond: async () => {
        await f.click('#network-add-bond');
        await f.fill(D + '-name', 'cmtest-bd0');
        await f.selectOption(D + '-method', 'none');
        await f.fill(D + '-ports', 'cmtest-p1 cmtest-p2');
        await f.click(D + '-keep-transient');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row('cmtest-bd0').waitFor({ timeout: 15000 });
        return await row('cmtest-bd0').locator('tr').first().innerText();
    },
    delmore: async () => {
        for (const n of ['cmtest-v10', 'cmtest-bd0']) {
            if (!await row(n).count()) continue;
            await expand(n);
            await f.click(`#network-${n}-remove`);
            await f.click('#network-remove-dialog-apply');
            await gone(f.locator('#network-remove-dialog'));
            await gone(row(n));
        }
    },
    file: async () => {
        await f.click('#network-add-file');
        await f.fill('#network-file-dialog-name', '45-cmtest-dm0.netdev');
        await f.fill('#network-file-dialog-text', '[NetDev]\nName=cmtest-dm0\nKind=dummy\n');
        await f.click('#network-file-dialog-keep-transient');
        await f.click('#network-file-dialog-apply');
        await gone(f.locator('#network-file-dialog'));
        await row('cmtest-dm0').waitFor({ timeout: 15000 });
        return await row('cmtest-dm0').locator('tr').first().innerText();
    },
    look: async () => {
        await expand(BR);
        await row(BR).getByRole('tab', { name: 'Configuration' }).click();
        await row(BR).locator('.network-link-files').waitFor({ timeout: 15000 });
        await shot('look');
        return (await row(BR).locator('.network-link-files').innerText()).slice(0, 600);
    },
    delete: async () => {
        await expand(BR);
        await row(BR).getByRole('tab', { name: 'Details' }).click();
        await f.click(`#network-${BR}-remove`);
        await f.click('#network-remove-dialog-apply');
        await gone(f.locator('#network-remove-dialog'));
        await gone(row(BR));
    },
    delfile: async () => {
        await expand('cmtest-dm0');
        await row('cmtest-dm0').getByRole('tab', { name: 'Configuration' }).click();
        await row('cmtest-dm0').locator('[data-file$="45-cmtest-dm0.netdev"] .network-file-delete').click();
        await f.click('#network-remove-file-dialog-apply');
        await gone(f.locator('#network-remove-file-dialog'));
        await gone(row('cmtest-dm0'));
    },
    // start a change and walk away once it is on the host, before it is confirmed: the host has to undo it
    abandon: async () => {
        await f.click('#network-add-bridge');
        await f.fill(D + '-name', 'cmtest-br2');
        await f.fill(D + '-addresses', '172.31.253.1/24');
        await f.click(D + '-keep-transient');
        await f.click(D + '-apply');
        await hostHas(f, ['ip', 'link', 'show', 'cmtest-br2']);
        await browser.close();
        return 'browser closed with the change on the host';
    },
}, 'add edit dup vlan bond look perm delmore file delfile delete');
