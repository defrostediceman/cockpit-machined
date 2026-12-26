// The preset, the order of rules, chains of one's own, and the zones of an earlier version, with the
// namespaces of fwnet2.sh (in just vm-check).
// Steps (CMTEST_STEPS): preset (presetkeep: also after a restart) open order restlock own clean, and convert with a file of zones on the host
// What the rules do to traffic is checked from the host, by just vm-check.
import { start, steps } from './lib.mjs';
import { addChain, addRule, clean, finish, gone, ready, rows, wizard } from './fwlib.mjs';
const t = await start('nftables');
const { f, shot } = t;
const preset = keep => async () => {
    await ready(f);
    await f.click('#firewall-preset');
    await f.check('#firewall-preset-dialog-keep-' + keep);
    await shot('fwr-preset');
    await finish(f, '#firewall-preset-dialog');
    await rows(f, 'input').first()
            .waitFor({ timeout: 15000 });
    return await rows(f, 'input').allInnerTexts();
};
await steps(t, 'fwr', {
    preset: preset('transient'),
    presetkeep: preset('permanent'),
    open: async () => await wizard(f, { from: ['address', '172.31.248.2'], services: '8080/tcp' }),
    // a rule that drops it comes last, and counts once it is moved in front
    order: async () => {
        await addRule(f, 'input', { action: 'drop', services: '8080/tcp', comment: 'cmtest last' });
        const last = await rows(f, 'input').count();
        await rows(f, 'input').nth(last - 1)
                .locator('.firewall-rule-up')
                .click();
        await gone(f.locator('#firewall-move-dialog'));
        await rows(f, 'input').nth(last - 2)
                .getByText('cmtest last')
                .waitFor({ timeout: 15000 });
        return await rows(f, 'input').allInnerTexts();
    },
    // without the rule for ssh and Cockpit the policy shuts this page out, which is refused
    restlock: async () => {
        await rows(f, 'input').filter({ hasText: 'cockpit' })
                .locator('.firewall-rule-remove')
                .click();
        return await finish(f, '#firewall-rule-remove-dialog', 'block access to this page');
    },
    own: async () => {
        await addChain(f, { kind: '', name: 'cmtest_own' });
        await addRule(f, 'cmtest_own', { services: 'ssh', action: 'reject' });
        return await addRule(f, 'input', { action: 'jump', target: 'cmtest_own', iif: 'cmtest-va0', place: '4' });
    },
    clean: async () => await clean(f),
    convert: async () => {
        await f.locator('#firewall-convert').waitFor({ timeout: 20000 });
        if (!await f.locator('#firewall-add-rule').isDisabled())
            throw new Error('zones can be changed before they are converted');
        await shot('fwr-zones');
        await f.click('#firewall-convert');
        await shot('fwr-convert');
        await finish(f, '#firewall-convert-dialog');
        await gone(f.locator('#firewall-zones'));
        await ready(f);
        return await f.locator('.firewall-chain').evaluateAll(all => all.map(c => c.dataset.chain).join(' '));
    },
}, 'preset open order restlock own clean');
