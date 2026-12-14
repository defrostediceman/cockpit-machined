// Forwarding, NAT and blocked networks of the firewall, with the namespaces of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): ab nat block up lock clean
// What the zones do to traffic is checked from the host, by just vm-check.
import { start, steps } from './lib.mjs';
import { zone, clean } from './fwlib.mjs';
const t = await start('nftables');
const { f, shot } = t;
// the zones are read once the button is live
await f.locator('#firewall-add-zone:not([disabled])').waitFor({ timeout: 20000 });
await steps(t, 'fwd', {
    // a may reach b through the host, and b may not reach a
    ab: async () => { await zone(f, 'cmtest_b', { interfaces: 'cmtest-vb0' }); return await zone(f, 'cmtest_a', { interfaces: 'cmtest-va0', forward: 'cmtest_b' }) },
    // what leaves through b comes from the address of the host there
    nat: async () => await zone(f, 'cmtest_b', { nat: true }),
    block: async () => { const r = await zone(f, 'cmtest_a', { blocked: '172.31.247.0/24' }); await shot('fwd-block'); return r },
    // the interfaces that this page comes through, with Cockpit allowed
    up: async () => { await zone(f, 'cmtest_up', { interfaces: 'enp0s2 enp0s3', allowed: 'ssh, cockpit', nat: true }); return await zone(f, 'cmtest_a', { forward: 'cmtest_b cmtest_up', blocked: '' }) },
    // and without Cockpit, which is refused
    lock: async () => await zone(f, 'cmtest_up', { allowed: 'ssh' }, 'shut the page out'),
    clean: async () => await clean(f),
}, 'ab nat block up lock clean');
