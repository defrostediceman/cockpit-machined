// Force stop and delete of the running, booted container with a published port that tboot.mjs makes
import { start, steps } from './lib.mjs';
const t = await start('machined/containers');
const { page, f } = t;
const C = 'cmtest-b1';
const crow = n => f.locator(`#containers-containers tbody:has(tr[data-row-name="${n}"])`);
const menu = async (n, item) => { await crow(n).locator('.pf-v6-c-table__action button').click(); await f.getByRole('menuitem', { name: item, exact: true }).click() };
await steps(t, 'force', {
    // it has to stay stopped, although it is one that starts again by itself
    'force-stop': async () => {
        await menu(C, 'Force stop'); await crow(C).locator('.ct-badge-container-exited').waitFor({ timeout: 30000 });
        await page.waitForTimeout(3000);
        if (!await crow(C).locator('.ct-badge-container-exited').count()) throw new Error('it did not stay stopped');
    },
    start: async () => { await menu(C, 'Start'); await crow(C).locator('.ct-badge-container-running').waitFor({ timeout: 30000 }) },
    // once it has had the time to boot, which the page cannot tell
    'delete-running': async () => { await page.waitForTimeout(5000); await menu(C, 'Delete'); await f.click('#btn-ctr-delete'); await crow(C).waitFor({ state: 'detached', timeout: 60000 }) },
});
