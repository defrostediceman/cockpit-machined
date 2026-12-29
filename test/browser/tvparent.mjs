// A VLAN on an interface that a file for several interfaces configures (80-wired.network of the test
// host is for en*): refused, as all of them would ask for the VLAN.  Once the interface has settings
// of this page, the VLAN goes onto it and nowhere else.  Only for the test host of test/vm (enp0s3).
// Steps (CMTEST_STEPS): refused parent vlan clean
import { start, steps } from './lib.mjs';
if (!process.env.CMTEST_URL) { console.log('refusing to run without CMTEST_URL'); process.exit(2) }
const t = await start('machined/network');
const { f } = t;
const D = '#network-link-dialog';
const P = 'enp0s3'; const V = 'cmtest-v12';
const row = n => f.locator(`tbody:has(tr[data-row-name="${n}"])`);
const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
const expand = async n => { if (!await row(n).locator('.pf-v6-c-table__expandable-row.pf-m-expanded').count()) await row(n).locator('.pf-v6-c-table__toggle button').click(); };
const fill = async () => {
    await row(P).waitFor({ timeout: 20000 });
    await f.click('#network-add-vlan');
    await f.fill(D + '-name', V);
    await f.selectOption(D + '-parent', P);
    await f.fill(D + '-vlan-id', '12');
    await f.selectOption(D + '-method', 'none');
    await f.click(D + '-keep-transient');
    await f.click(D + '-apply');
};
await steps(t, 'vparent', {
    refused: async () => {
        await fill();
        const alert = f.locator(D + ' .pf-v6-c-alert').filter({ hasText: 'and other interfaces, which' });
        await alert.waitFor({ timeout: 15000 });
        const text = await alert.innerText();
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(f.locator(D));
        return text;
    },
    vlan: async () => {
        await fill();
        await gone(f.locator(D));
        await row(V).waitFor({ timeout: 15000 });
        return await row(V).locator('tr').first().innerText();
    },
    parent: async () => {
        await expand(P);
        await f.click(`#network-${P}-edit`);
        await f.locator(D + '-apply:not([disabled])').waitFor();
        const method = await f.inputValue(D + '-method');
        await f.click(D + '-keep-transient');
        await f.click(D + '-apply');
        await gone(f.locator(D));
        return 'method ' + method;
    },
    clean: async () => {
        for (const n of [V, P]) {
            await row(n).waitFor({ timeout: 20000 });
            await expand(n);
            if (!await f.locator(`#network-${n}-remove`).count()) continue;
            await f.click(`#network-${n}-remove`);
            await f.click('#network-remove-dialog-apply');
            await gone(f.locator('#network-remove-dialog'));
        }
    },
}, 'refused parent vlan clean');
