// Forwarding, NAT, port forwards and sets of the firewall, with the namespaces of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): ab nat port both set lock clean
// What the rules do to traffic is checked from the host, by just vm-check.
import { start, steps } from './lib.mjs';
import { addChain, addRule, addSet, clean, ready, wizard } from './fwlib.mjs';
const t = await start('nftables');
const { f, shot } = t;
await ready(f);
const A = ['interface', 'cmtest-va0'];
const B = ['interface', 'cmtest-vb0'];
await steps(t, 'fwd', {
    // a may reach b through the host, and b may not reach a
    ab: async () => { await addChain(f, { kind: 'forward', policy: 'drop' }); return await wizard(f, { from: A, to: B }) },
    // what leaves through b comes from the address of the host there
    nat: async () => { await addChain(f, { kind: 'postrouting' }); return await addRule(f, 'postrouting', { action: 'masquerade', oif: 'cmtest-vb0', family: 'ip' }) },
    // a port of the host that is one of b
    port: async () => {
        await addChain(f, { kind: 'prerouting' });
        return await addRule(f, 'prerouting', { action: 'dnat', address: '172.31.247.2', port: '8081', services: '8088/tcp', iif: 'cmtest-va0' });
    },
    both: async () => await wizard(f, { from: B, to: A, services: '8081/tcp', both: true }),
    // a set of addresses that a never reaches
    set: async () => {
        await addSet(f, { name: 'cmtest_blocked', type: 'addresses', elements: '172.31.247.0/24\nfd00::/8' });
        const nft = await wizard(f, { from: A, to: ['set', 'cmtest_blocked'], action: 'reject' });
        await shot('fwd-set');
        return nft;
    },
    // the port of this page for someone else, which is refused
    lock: async () => await addRule(f, 'prerouting', { action: 'dnat', address: '172.31.247.2', services: 'cockpit' }, { refused: 'block access to this page' }),
    clean: async () => await clean(f),
}, 'ab nat port both set lock clean');
