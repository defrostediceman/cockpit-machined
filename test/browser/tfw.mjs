// The wizard of the firewall, for the throwaway interface cmtest-va0 of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): block allow perm lock delete, and abandon by itself.
// What the rules do to traffic is checked from the host, by just vm-check.
import { start, steps, hostHas } from './lib.mjs';
import { W, chain, clean, fill, gone, ready, rows, wizard } from './fwlib.mjs';
const t = await start('nftables');
const { browser, f, shot } = t;
await ready(f);
await steps(t, 'fw', {
    block: async () => await wizard(f, { from: ['interface', 'cmtest-va0'], action: 'reject', look: name => shot('fw-wizard-' + name) }),
    // a rule for what is blocked already goes in front of that
    allow: async () => {
        await wizard(f, { from: ['interface', 'cmtest-va0'], services: 'ssh, 8080/tcp', comment: 'cmtest' });
        await shot('fw-rules');
        return await rows(f, 'input').allInnerTexts();
    },
    perm: async () => {
        await rows(f, 'input').filter({ hasText: 'cmtest' }).first()
                .locator('.firewall-rule-edit')
                .click();
        await shot('fw-edit');
        await fill(f, '#firewall-rule-dialog', { comment: 'cmtest for good' }, { keep: 'permanent' });
        await gone(f.locator('#firewall-transient'));
        await chain(f, 'input').getByText('cmtest for good')
                .waitFor({ timeout: 15000 });
    },
    // a rule that would shut this page out is refused, with the words of the guard
    lock: async () => await wizard(f, { services: 'cockpit', action: 'drop', refused: 'block access to this page' }),
    delete: async () => await clean(f),
    // start a change and walk away once it is on the host, before it is confirmed: the host has to undo it
    abandon: async () => {
        await f.click('#firewall-add-rule');
        await f.selectOption(W + '-from', 'interface');
        await f.fill(W + '-from-value', 'cmtest-va0');
        await f.click(W + '-next');
        await f.check(W + '-everything');
        await f.selectOption(W + '-action', 'drop');
        await f.fill(W + '-comment', 'cmtest_gone');
        await f.click(W + '-next');
        await f.check(W + '-keep-permanent');
        await f.click(W + '-apply');
        await hostHas(f, ['grep', '-q', 'cmtest_gone', '/etc/nftables/cockpit-nftables.nft']);
        await hostHas(f, ['nft', 'list', 'table', 'inet', 'cockpit_nftables']);
        await browser.close();
        return 'browser closed with the change on the host';
    },
}, 'block allow perm lock delete');
