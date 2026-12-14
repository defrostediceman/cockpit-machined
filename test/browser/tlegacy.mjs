// The firewall of builds before 0.6: the page finds it and removes it.
// The host needs table inet cockpit_machined or its files first (just vm-check firewall sets them up).
import { start, steps } from './lib.mjs';
const t = await start('nftables');
const { f, shot } = t;
await steps(t, 'fw-legacy', {
    found: async () => {
        await f.locator('#firewall-legacy').waitFor({ timeout: 20000 });
        await shot('fw-legacy');
        return await f.locator('#firewall-legacy').innerText();
    },
    remove: async () => {
        await f.click('#firewall-legacy button:has-text("Remove it")');
        await f.locator('#firewall-legacy').waitFor({ state: 'detached', timeout: 20000 });
        return 'removed';
    },
});
