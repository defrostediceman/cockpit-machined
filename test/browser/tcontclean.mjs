// Delete every cmtest-* container and image through the containers page, and nothing else
import { start, steps } from './lib.mjs';
const t = await start('machined/containers');
const { f } = t;
await steps(t, 'contclean', {
    clean: async () => {
        await f.locator('#containers-containers').waitFor({ timeout: 20000 });
        const show = f.getByRole('button', { name: 'Show images' }); if (await show.count()) await show.click();
        const deleted = [];
        for (const [card, btn] of [['#containers-containers', '#btn-ctr-delete'], ['#containers-images', '#btn-img-delete']]) {
            for (;;) {
                const row = f.locator(`${card} tbody:has(tr[data-row-name^="cmtest-"])`).first();
                if (!await row.count()) break;
                const name = await row.locator('tr').first().getAttribute('data-row-name');
                await row.locator('.pf-v6-c-table__action button.pf-v6-c-menu-toggle').click();
                await f.getByRole('menuitem', { name: 'Delete', exact: true }).click();
                await f.click(btn);
                await f.locator(`${card} tr[data-row-name="${name}"]`).waitFor({ state: 'detached', timeout: 60000 });
                deleted.push(name);
            }
        }
        return 'deleted: ' + deleted.join(' ');
    },
});
