// The networking page: changes to systemd-networkd, with throwaway cmtest-* interfaces only.
// Steps (CMTEST_STEPS): add edit dup vlan bond look perm delmore file delfile delete, and by themselves abandon, dropin,
// vlans, vlansoff, vlanson, dropclear, addroute, replace, sharedfile, shippedfile and changedfile.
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
    // a bridge that keeps VLANs apart: made so, or changed later
    vlans: async () => {
        await f.click('#network-add-bridge');
        await f.fill(D + '-name', 'cmtest-br3');
        await f.selectOption(D + '-method', 'none');
        await f.check(D + '-vlan-aware');
        await f.fill(D + '-ports', 'cmtest-p*');
        await f.fill(D + '-vlans', '10 20-22');
        await f.click(D + '-apply');
        await f.locator(D + ' .pf-m-error').first().waitFor({ timeout: 5000 });
        await f.fill(D + '-ports', 'cmtest-p0');
        await f.click(D + '-keep-transient');
        await shot('vlans');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row('cmtest-br3').waitFor({ timeout: 15000 });
    },
    vlansoff: async () => {
        await expand('cmtest-br3');
        await f.click('#network-cmtest-br3-edit');
        await f.locator(D + '-apply:not([disabled])').waitFor();
        if (await f.inputValue(D + '-vlans') != '10 20-22')
            throw new Error('the VLANs are not shown');
        await f.uncheck(D + '-vlan-aware');
        await f.click(D + '-apply');
        await gone(f.locator(D));
    },
    vlanson: async () => {
        await expand('cmtest-br3');
        await f.click('#network-cmtest-br3-edit');
        await f.locator(D + '-apply:not([disabled])').waitFor();
        await f.check(D + '-vlan-aware');
        await f.fill(D + '-vlans', '10');
        await f.click(D + '-apply');
        await gone(f.locator(D));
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
    // an interface of a file of the image that comes first: routes go into a drop-in for that file
    dropin: async () => {
        await row('cmtest-im0').waitFor({ timeout: 20000 });
        await expand('cmtest-im0');
        await f.click('#network-cmtest-im0-edit');
        await f.locator(D + '-dropin').waitFor({ timeout: 20000 });
        await f.locator(D + '-fixed-routes', { hasText: '10.126.0.0/16 via 172.31.230.254' }).waitFor({ timeout: 20000 });
        if (await f.locator(D + '-addresses').count() > 0)
            throw new Error('the dialog offers addresses where only routes can be added');
        await f.fill(D + '-routes', '10.125.0.0/16 via 172.31.230.254 metric 7');
        await shot('dropin');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row('cmtest-im0').getByRole('tab', { name: 'Routes' }).click();
        await f.locator('.network-link-routes tbody').getByText('10.125.0.0/16').waitFor({ timeout: 20000 });
        return 'route added in a drop-in';
    },
    dropclear: async () => {
        await expand('cmtest-im0');
        await f.click('#network-cmtest-im0-edit');
        await f.locator(D + '-dropin').waitFor({ timeout: 20000 });
        const before = await f.inputValue(D + '-routes');
        await f.fill(D + '-routes', '');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        return 'was ' + before;
    },
    // a file of the image that comes after those of the page: a route alone goes into a drop-in
    addroute: async () => {
        await editImage();
        const now = await f.inputValue(D + '-routes');
        if (now != '10.126.0.0/16 via 172.31.230.254')
            throw new Error('the routes of the file are not in the field: ' + now);
        await f.locator(D + '-other-file').waitFor({ timeout: 20000 });
        await f.fill(D + '-routes', now + ', 10.127.0.0/16 via 172.31.230.254 metric 9');
        await f.locator(D + '-adds-routes').waitFor({ timeout: 20000 });
        await shot('addroute');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        return 'route added, the file stays';
    },
    // any other change gives the interface a file of its own, and says so
    replace: async () => {
        await editImage();
        const now = await f.inputValue(D + '-routes');
        if (!now.includes('10.127.0.0/16'))
            throw new Error('the route of the drop-in is not in the field: ' + now);
        await f.fill(D + '-addresses', '172.31.230.1/24, fd00:cafe:2::1/64');
        await f.fill(D + '-gateway', '172.31.230.254, fd00:cafe:2::fe');
        await f.fill(D + '-mtu', '1400');
        await f.locator(D + '-other-file').waitFor({ timeout: 20000 });
        await f.click(D + '-apply');
        await gone(f.locator(D));
        return 'was ' + now;
    },
    // a file for several interfaces that comes first: a route would be for all of them
    sharedfile: async () => {
        await editImage();
        await f.locator(D + '-blocked').waitFor({ timeout: 20000 });
        if (await f.locator(D + '-apply').isEnabled())
            throw new Error('a route can be saved for all interfaces of the file');
        await shot('sharedfile');
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(f.locator(D));
        return 'refused';
    },
    // a file of a configuration extension: no Edit and no Delete, but a drop-in
    shippedfile: async () => {
        const actions = await configurationOf('cmtest-cx0', 'network-file-shipped');
        if (await actions.locator('.network-file-edit, .network-file-delete').count())
            throw new Error('the file of an extension can be edited or deleted');
        await shot('shippedfile');
        await actions.locator('.network-file-extend').click();
        await f.fill('#network-file-dialog-text', '[Network]\nAddress=172.31.228.1/24\n');
        await shot('extendfile');
        await f.click('#network-file-dialog-apply');
        await gone(f.locator('#network-file-dialog'));
        return 'drop-in added';
    },
    // the host has a file of its own in the place of that of the extension
    changedfile: async () => {
        const actions = await configurationOf('cmtest-cx0', 'network-file-changed');
        if (await actions.locator('.network-file-delete').count() || !await actions.locator('.network-file-edit').count())
            throw new Error('a changed file of an extension can be deleted, or not be edited');
        await shot('changedfile');
        return 'marked';
    },
}, 'add edit dup vlan bond look perm delmore file delfile delete');

async function editImage() {
    await row('cmtest-im0').waitFor({ timeout: 20000 });
    await expand('cmtest-im0');
    await f.click('#network-cmtest-im0-edit');
    await f.locator(D + '-routes').waitFor({ timeout: 20000 });
}

async function configurationOf(name, mark) {
    await row(name).waitFor({ timeout: 20000 });
    await expand(name);
    await row(name).getByRole('tab', { name: 'Configuration' }).click();
    const actions = row(name).locator('[data-file="/etc/systemd/network/30-cmtest-cx.network"]');
    await actions.locator('.' + mark).waitFor({ timeout: 20000 });
    return actions;
}
