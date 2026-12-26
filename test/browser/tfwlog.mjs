// What rules count and log, with the namespaces of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): rule policy other clean
import { onHost, start, steps } from './lib.mjs';
import { addChain, addRule, chain, clean, ready, rows } from './fwlib.mjs';
const t = await start('nftables');
const { f, shot } = t;
await ready(f);

// Connect from a namespace until the card lists it: the page reads from when it knows the rules, and gets packets up to a second late
async function logged(from, address, want) {
    for (const until = Date.now() + 30000; ;) {
        await onHost(f, ['sh', '/run/cmtest/fwnet2.sh', from, 'curl', '-s', '-m', '1', 'http://' + address]);
        await new Promise(resolve => setTimeout(resolve, 500));
        const listed = await f.locator('#firewall-logged tbody tr').evaluateAll(all => all.map(tr => [...tr.cells].slice(1).map(cell => cell.textContent.trim())
                .join(', ')));
        if (listed.includes(want)) return want;
        if (Date.now() > until)
            throw new Error(`the page does not list "${want}", but: ${[...new Set(listed)].join('; ') || 'nothing'}`);
    }
}

async function counted(row) {
    const count = row.locator('[data-label="Packets"]', { hasText: /[1-9]/ });
    await count.waitFor({ timeout: 15000 });
    return `${await count.innerText()} packets`;
}

await steps(t, 'fwlog', {
    // the chain comes with rules for replies and for invalid packets
    rule: async () => {
        await addChain(f, { kind: 'input' }, { keep: 'permanent' });
        await addRule(f, 'input', { action: 'drop', services: '8080/tcp', iif: 'cmtest-va0', log: true }, { keep: 'permanent' });
        const row = rows(f, 'input').nth(2);
        await row.getByText('logged', { exact: true }).waitFor({ timeout: 15000 });
        const packet = await logged('a', '172.31.248.1:8080', 'cmtest-va0, 172.31.248.2, 172.31.248.1, 8080/tcp, input 3');
        const count = await counted(row);
        await shot('fwlog-rule');
        return `${packet}; ${count}`;
    },
    policy: async () => {
        await addChain(f, { kind: 'forward', policy: 'drop', log: true }, { keep: 'permanent' });
        const packet = await logged('a', '172.31.247.2:8081', 'cmtest-va0 \u2192 cmtest-vb0, 172.31.248.2, 172.31.247.2, 8081/tcp, forward policy');
        const count = await counted(chain(f, 'forward').locator('tbody tr', { hasText: 'Drop everything else' }));
        return `${packet}; ${count}`;
    },
    // a rule of someone else, with a group of its own
    other: async () => {
        const nft = async command => {
            const { ok, out } = await onHost(f, ['nft', command]);
            if (!ok) throw new Error(out);
        };
        await nft('add table ip cmtest_log; add chain ip cmtest_log input { type filter hook input priority -10; }; ' +
            'add rule ip cmtest_log input iifname "cmtest-vb0" tcp dport 8080 log prefix "cmtest " group 7');
        const packet = await logged('b', '172.31.247.1:8080', 'cmtest-vb0, 172.31.247.2, 172.31.247.1, 8080/tcp, cmtest');
        await f.locator('#firewall-logged').scrollIntoViewIfNeeded();
        await shot('fwlog-other');
        await nft('delete table ip cmtest_log');
        return packet;
    },
    clean: async () => await clean(f),
}, 'rule policy other clean');
