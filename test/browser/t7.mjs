// Delete the virtual machines that other scripts here leave behind: every one called cmtest-new, cmtest-imp, cmtest-alp, cmtest-ui or cmtest-copy
import { start, steps } from './lib.mjs';
import { id, remove } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
await steps(t, 't7', {
    delete: async () => {
        await f.locator('#import-existing-vm').waitFor({ timeout: 20000 });
        const deleted = [];
        for (const n of ['cmtest-new', 'cmtest-imp', 'cmtest-alp', 'cmtest-ui', 'cmtest-copy']) {
            if (!await f.locator(id(n) + '-state').count()) continue;
            await remove(page, f, n);
            deleted.push(n);
        }
        await shot('clean');
        return 'deleted: ' + deleted.join(' ');
    },
});
