// Network cards of the virtual machine cmtest-fu that tfirst.mjs makes: a MAC address for the first, and two more.
// just vm-check looks into the guest for them.
// Steps (CMTEST_STEPS): bad first add restart look vlan trunk untagged remove
import { start, steps } from './lib.mjs';
import { id, state, GUEST } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const n = 'cmtest-fu'; const K = id(n); const D = '#vm-network-dialog';
const gone = dialog => f.locator(dialog).waitFor({ state: 'detached', timeout: 30000 });
const mac = (card, address) => f.locator(`${K}-network${card}-mac`, { hasText: address }).waitFor({ timeout: 15000 });
const setVlan = async (vlan, text) => {
    await f.click(K + '-network-3-edit');
    await f.selectOption('#vm-network-vlan', vlan);
    await f.click(D + '-apply');
    await gone(D);
    await f.locator(K + '-network-3-type', { hasText: text }).waitFor({ timeout: 15000 });
};
await f.click(K + '-name');
await steps(t, 'cards', {
    bad: async () => {
        await f.click(K + '-network-edit');
        await f.fill('#vm-network-mac', '53:54:00:aa:00:01');
        await f.locator(D + '-apply[disabled]').waitFor({ timeout: 5000 });
        await shot('cards-bad');
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(D);
    },
    first: async () => {
        await f.click(K + '-network-edit');
        await f.fill('#vm-network-mac', '52-54-00-AA-00-01');
        await f.click(D + '-apply');
        await gone(D);
        await mac('', '52:54:00:aa:00:01');
    },
    add: async () => {
        for (const card of [2, 3]) {
            await f.click(K + '-network-add');
            if (!/^52:54:00:/.test(await f.inputValue('#vm-network-mac')))
                throw new Error('no address was suggested');
            // the first card has this one
            await f.fill('#vm-network-mac', '52:54:00:aa:00:01');
            await f.click(D + '-apply');
            await f.locator(D, { hasText: 'cannot have the same MAC address' }).waitFor({ timeout: 10000 });
            await f.fill('#vm-network-mac', '52:54:00:aa:00:0' + card);
            await shot('cards-add');
            await f.click(D + '-apply');
            await gone(D);
            await mac('-' + card, '52:54:00:aa:00:0' + card);
        }
    },
    restart: async () => {
        await f.click(K + '-shutdown-button'); await f.click(K + '-off-confirm');
        await f.locator(K + '-run:not([disabled])').waitFor({ timeout: GUEST });
        await page.waitForTimeout(2000);
        await f.click(K + '-run');
        await state(f, n, 'Running', 120000);
    },
    look: async () => {
        await f.locator(K + '-network-3-source', { hasText: 'vt-cmtest-fu+3' }).waitFor({ timeout: 30000 });
        await f.locator(K + '-addresses').waitFor({ timeout: GUEST });
        await f.locator(K + '-networks').scrollIntoViewIfNeeded();
        await shot('cards');
        return await f.locator(K + '-networks').innerText();
    },
    // onto a bridge that keeps VLANs apart, which just vm-check makes
    vlan: async () => {
        await f.click(K + '-network-3-edit');
        await f.click('#vm-network-bridge');
        // made without systemd-networkd, which would not put the VM into it
        if (await f.locator('#vm-network-bridge-name option', { hasText: 'cmtest-br4' }).count())
            throw new Error('a bridge is offered that cannot be used');
        await f.selectOption('#vm-network-bridge-name', 'cmtest-br3');
        await f.selectOption('#vm-network-vlan', 'one');
        await f.locator(D + '-apply[disabled]').waitFor({ timeout: 5000 });
        await f.fill('#vm-network-vlan-id', '10');
        await shot('cards-vlan');
        await f.click(D + '-apply');
        await gone(D);
        await f.locator(K + '-network-3-type', { hasText: 'Bridge cmtest-br3, VLAN 10' }).waitFor({ timeout: 15000 });
    },
    trunk: () => setVlan('all', 'Bridge cmtest-br3, all VLANs'),
    untagged: () => setVlan('none', /^Bridge cmtest-br3$/),
    remove: async () => {
        await f.click(K + '-network-2-remove'); await f.click('#vm-remove-network-dialog-apply');
        await gone('#vm-remove-network-dialog');
        await gone(K + '-network-2-type');
    },
}, 'bad first add restart look remove');
