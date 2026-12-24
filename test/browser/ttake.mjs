// The network page and interfaces that systemd-networkd did not manage before, and a DHCP server on a bridge.
// just vm-check makes cmtest-tk0 with addresses and routes of its own, and checks what the host does.
// Steps (CMTEST_STEPS): take (the browser goes away after it) dhcp nodns clean
import { start, steps, hostHas } from './lib.mjs';
const t = await start('machined/network');
const { browser, f } = t;
await f.locator('#network-managed').waitFor({ timeout: 20000 });
const D = '#network-link-dialog';
const BR = 'cmtest-br4';
const row = n => f.locator(`tbody:has(tr[data-row-name="${n}"])`);
const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
const edit = async n => {
    await row(n).waitFor({ timeout: 20000 });
    const button = f.locator(`#network-${n}-edit`);
    if (!await button.isVisible())
        await row(n).locator('.pf-v6-c-table__toggle button').click();
    await button.click();
    await f.locator(D + '-apply:not([disabled])').waitFor({ timeout: 20000 });
};

await steps(t, 'take', {
    // an address of its own for an interface that someone else set up, until the next boot, and nobody confirms it
    take: async () => {
        await edit('cmtest-tk0');
        await f.selectOption(D + '-method', 'manual');
        await f.fill(D + '-addresses', '172.31.242.1/24');
        await f.click(D + '-keep-transient');
        await t.shot('take');
        await f.click(D + '-apply');
        await hostHas(f, ['sh', '-c', 'ip -br addr show cmtest-tk0 | grep -q 172.31.242.1/24']);
        await browser.close();
        return 'browser closed with the interface taken over';
    },
    // a bridge that hands out addresses and DNS servers to what is plugged into it, and waits for nobody
    dhcp: async () => {
        await f.click('#network-add-bridge');
        await f.fill(D + '-name', BR);
        await f.fill(D + '-addresses', '172.31.243.1/24');
        await f.fill(D + '-dns', '192.0.2.53, 192.0.2.54');
        await f.check(D + '-dhcp-server');
        await f.fill(D + '-ports', 'cmtest-q*');
        await f.click(D + '-keep-transient');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row(BR).waitFor({ timeout: 15000 });
        return await row(BR).locator('tr').first().innerText();
    },
    // without DNS servers of its own it hands out those of the host
    nodns: async () => {
        await edit(BR);
        await f.fill(D + '-dns', '');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        return 'no DNS servers';
    },
    clean: async () => {
        const button = f.locator(`#network-${BR}-remove`);
        if (!await button.isVisible())
            await row(BR).locator('.pf-v6-c-table__toggle button').click();
        await button.click();
        await f.click('#network-remove-dialog-apply');
        // the change is confirmed once the dialog closes, and undone if the page goes away before
        await gone(f.locator('#network-remove-dialog'));
        await gone(row(BR));
        return 'deleted';
    },
}, 'take');
