// The page for customised units: the cmtest-* units that just vm-check puts on the host.  It changes nothing.
// Steps (CMTEST_STEPS): look files filter transient
import { start, steps } from './lib.mjs';
const t = await start('machined/units', { readOnly: true });
const { f } = t;
await f.locator('#units-list').waitFor({ timeout: 20000 });
const row = n => f.locator(`tbody:has(tr[data-row-id="system:${n}"])`);
const has = async (n, ...texts) => { for (const text of texts) await row(n).getByText(text, { exact: true }).first().waitFor({ timeout: 20000 }); };
const gone = n => row(n).waitFor({ state: 'detached', timeout: 20000 });
const shot = name => t.shot('units-' + name);
await steps(t, 'units', {
    look: async () => {
        await has('cmtest-added.service', 'Added', 'active (exited)');
        await has('cmtest-failed.service', 'Added', 'failed');
        await has('cmtest-masked.service', 'Masked');
        await has('systemd-timedated.service', 'Extended');
        await has('cmtest-t@.service', 'Added', '1 instance, 1 active');
        if (await row('cmtest-run.service').count())
            throw new Error('a transient unit is shown as if somebody had written it');
        await shot('look');
        return await f.locator('#units-count').innerText();
    },
    files: async () => {
        await row('systemd-timedated.service').locator('.pf-v6-c-table__toggle button').click();
        const text = row('systemd-timedated.service').locator('pre');
        await text.getByText('CMTEST=extended').waitFor({ timeout: 20000 });
        const all = await text.innerText();
        if (!(all.indexOf('# /usr/lib/systemd/system/systemd-timedated.service') == 0 &&
              all.indexOf('# /etc/systemd/system/systemd-timedated.service.d/cmtest.conf') > 0))
            throw new Error('the files are not in the order of systemd: ' + all.slice(0, 200));
        await shot('files');
    },
    filter: async () => {
        await f.selectOption('#units-state', 'failed');
        await gone('cmtest-added.service');
        await has('cmtest-failed.service', 'failed');
        await f.selectOption('#units-state', 'masked');
        await gone('cmtest-failed.service');
        await has('cmtest-masked.service', 'Masked');
        await f.selectOption('#units-state', 'all');
        await f.fill('#units-filter input', 'cmtest-add');
        await gone('cmtest-masked.service');
        await has('cmtest-added.service', 'Added');
        await f.fill('#units-filter input', '');
    },
    transient: async () => {
        await f.selectOption('#units-place', 'transient');
        await has('cmtest-run.service', 'Transient');
        await gone('cmtest-added.service');
        await shot('transient');
    },
}, 'look files filter transient');
