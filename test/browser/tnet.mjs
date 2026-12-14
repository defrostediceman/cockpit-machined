// The networking page: read only
import { start, steps } from './lib.mjs';
const t = await start('machined/network', { readOnly: true });
const { f, shot } = t;
await steps(t, 'net', {
    look: async () => {
        await f.locator('#network-managed tbody tr[data-row-name]').first().waitFor({ timeout: 20000 });
        const first = await f.locator('#network-managed tbody tr[data-row-name]').first().getAttribute('data-row-name');
        const row = f.locator(`#network-managed tbody:has(tr[data-row-name="${first}"])`);
        await row.locator('.pf-v6-c-table__toggle button').click();
        await row.getByRole('tab', { name: 'Configuration' }).click();
        await row.locator('.network-link-files').waitFor({ timeout: 15000 });
        await shot('net-overview');
        return (await f.locator('#app').innerText()).slice(0, 900);
    },
});
