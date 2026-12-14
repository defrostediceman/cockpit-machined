// The firewall page, looking only
import { start, steps } from './lib.mjs';
const t = await start('nftables', { readOnly: true });
const { f, shot } = t;
await steps(t, 'fw-look', {
    look: async () => {
        // the zones are read once the button is live
        await f.locator('#firewall-add-zone:not([disabled])').waitFor({ timeout: 20000 });
        await shot('fw-look');
        return (await f.locator('#app').innerText()).slice(0, 500);
    },
});
