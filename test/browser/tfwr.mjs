// Rules by source address and the zone for all other interfaces, with the namespaces of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): src rest restlock restok fwd clean overlap clean
// What the zones do to traffic is checked from the host, by just vm-check.
import { start, steps } from './lib.mjs';
import { zone, clean } from './fwlib.mjs';
const t = await start('nftables');
const { f, shot } = t;
// the zones are read once the button is live
await f.locator('#firewall-add-zone:not([disabled])').waitFor({ timeout: 20000 });
await steps(t, 'fwr', {
    // 172.31.248.2 is the namespace a, and nobody has the other address
    src: async () => await zone(f, 'cmtest_a', { interfaces: 'cmtest-va0', allowed: '8080/tcp@172.31.248.2, ssh@172.31.248.99' }),
    rest: async () => await zone(f, 'cmtest_rest', { interfaces: '*', allowed: 'ssh, cockpit', nat: true }),
    // Cockpit from somewhere else only shuts this page out, and is refused
    restlock: async () => await zone(f, 'cmtest_rest', { allowed: 'ssh, cockpit@192.168.99.0/24' }, 'shut the page out'),
    // 10.0.2.0/24 is where the page comes from on the test host
    restok: async () => await zone(f, 'cmtest_rest', { allowed: 'ssh, cockpit@10.0.2.0/24' }),
    fwd: async () => { const r = await zone(f, 'cmtest_a', { forward: 'cmtest_rest' }); await shot('fwr'); return r },
    // an interface with its full name in one zone stays there, whatever a pattern of another zone says
    overlap: async () => { await zone(f, 'cmtest_a', { interfaces: 'cmtest-va0', allowed: '8080/tcp' }); await zone(f, 'cmtest_wide', { interfaces: 'cmtest-v*' }); return await zone(f, 'cmtest_a', { allowed: '8080/tcp, ssh' }) },
    clean: async () => await clean(f),
}, 'src rest restlock restok fwd clean overlap clean');
