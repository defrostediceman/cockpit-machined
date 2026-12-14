// Firewall zones: one zone for the throwaway interface cmtest-va0 of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): add allow perm lock delete, and abandon by itself.
// What the zones do to traffic is checked from the host, by just vm-check.
import { start, steps, hostHas } from './lib.mjs';
const t = await start('nftables');
const { browser, f, shot } = t;
// the zones are read once the button is live
await f.locator('#firewall-add-zone:not([disabled])').waitFor({ timeout: 20000 });
const Z = 'cmtest';
const D = '#firewall-zone-dialog';
const row = n => f.locator(`#firewall-zones tr[data-row-name="${n}"]`);
const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
await steps(t, 'fw', {
    add: async () => {
        await f.click('#firewall-add-zone');
        await f.fill(D + '-name', Z);
        await f.fill(D + '-interfaces', 'cmtest-va0');
        await f.click(D + '-keep-transient');
        await shot('fw-add');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row(Z).waitFor({ timeout: 15000 });
        return await row(Z).innerText() + ' | ' + await f.locator('#firewall-zones .pf-v6-c-card__title').innerText();
    },
    allow: async () => {
        await row(Z).locator('.firewall-zone-edit').click();
        await f.fill(D + '-allowed', 'ssh, 8080/tcp');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await row(Z).getByText('ssh').waitFor({ timeout: 15000 });
        return await row(Z).innerText();
    },
    perm: async () => {
        await row(Z).locator('.firewall-zone-edit').click();
        await f.click(D + '-keep-permanent');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        await gone(f.locator('#firewall-zones-transient'));
        await f.locator('#firewall-zones').scrollIntoViewIfNeeded();
        await shot('fw-perm');
        return await f.locator('#firewall-zones .pf-v6-c-card__title').innerText();
    },
    // a zone that would shut this page out is refused, with the words of the guard
    lock: async () => {
        await f.click('#firewall-add-zone');
        await f.fill(D + '-name', 'cmtest_lock');
        await f.fill(D + '-interfaces', 'enp0s2 enp0s3');
        await f.fill(D + '-allowed', 'ssh');
        await f.click(D + '-keep-transient');
        await f.click(D + '-apply');
        const alert = f.locator(D + ' .pf-v6-c-alert', { hasText: 'shut the page out' });
        await alert.waitFor({ timeout: 15000 });
        const text = await alert.innerText();
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(f.locator(D));
        if (await row('cmtest_lock').count())
            throw new Error('the zone that was refused is listed');
        return text;
    },
    delete: async () => {
        await row(Z).locator('.firewall-zone-remove').click();
        await f.click('#firewall-zone-remove-dialog-apply');
        await gone(f.locator('#firewall-zone-remove-dialog'));
        await gone(row(Z));
    },
    // start a change and walk away once it is on the host, before it is confirmed: the host has to undo it
    abandon: async () => {
        await f.click('#firewall-add-zone');
        await f.fill(D + '-name', 'cmtest_gone');
        await f.fill(D + '-interfaces', 'cmtest-va0');
        await f.click(D + '-keep-permanent');
        await f.click(D + '-apply');
        await hostHas(f, ['grep', '-q', 'cmtest_gone', '/etc/nftables/cockpit-nftables.nft']);
        await hostHas(f, ['nft', 'list', 'table', 'inet', 'cockpit_nftables']);
        await browser.close();
        return 'browser closed with the change on the host';
    },
}, 'add allow perm lock delete');
