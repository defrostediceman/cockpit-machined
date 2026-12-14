// Only for the test host of test/vm: give the interface that Cockpit is reached through an address
// that cuts the connection, and leave the rest to the host, which undoes the change after 30 seconds.
// That it did is checked from the host, through its second network card, by just vm-check.
import { start, steps } from './lib.mjs';
if (!process.env.CMTEST_URL) { console.log('refusing to run without CMTEST_URL'); process.exit(2) }
const t = await start('machined/network');
const { page, f, shot } = t;
await f.locator('#network-managed').waitFor({ timeout: 20000 });
const N = 'enp0s2'; const D = '#network-link-dialog';
await steps(t, 'cut', {
    cut: async () => {
        await f.locator(`tbody:has(tr[data-row-name="${N}"]) .pf-v6-c-table__toggle button`).click();
        await f.click(`#network-${N}-edit`);
        await f.locator(D + '-apply:not([disabled])').waitFor();
        await f.selectOption(D + '-method', 'manual');
        await f.fill(D + '-addresses', '10.0.2.99/24');
        await f.fill(D + '-gateway', '10.0.2.2');
        await f.click(D + '-keep-permanent');
        await f.click(D + '-apply');
        const applied = Date.now();
        // The page is cut off now.  Either the dialog says that the change was undone, once the host
        // answers again, or Cockpit has given up on the connection by then and says that.
        const undone = f.locator(D + ' .pf-v6-c-alert', { hasText: 'undone' });
        const lost = page.locator('.curtains-ct, #machine-reconnect').first();
        const closed = f.locator(D).waitFor({ state: 'detached', timeout: 90000 }).then(() => 'closed', () => null);
        const said = await Promise.race([
            undone.waitFor({ timeout: 90000 }).then(() => 'undone', () => null),
            lost.waitFor({ timeout: 90000 }).then(() => 'lost', () => null),
            closed,
        ]);
        await shot('cut-after').catch(() => {});
        const after = ((Date.now() - applied) / 1000).toFixed(0) + 's';
        if (said == 'undone')
            return `after ${after}: ` + await undone.innerText();
        if (said == 'lost')
            return `after ${after}: Cockpit lost the connection`;
        throw new Error(said == 'closed' ? 'the dialog closed as if the change had worked' : 'the page said nothing for 90 seconds');
    },
});
