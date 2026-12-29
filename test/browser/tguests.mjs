// Guests in the units of somebody else.  Needs the units cmtest-g-ct (a container, cmtest-gct), cmtest-g-vm (a
// virtual machine behind a wrapper, cmtest-gvm) and cmtest-g-scope (one with a scope of its own, cmtest-gsc).  All
// of them start again by themselves when they end in any other way than by their unit.
import { start, steps } from './lib.mjs';
const page = process.env.CMTEST_STEPS?.startsWith('ct') ? 'machined/containers' : 'machined';
const t = await start(page);
const { f, shot } = t;
const wait = ms => t.page.waitForTimeout(ms);
const C = 'cmtest-gct';
const crow = f.locator(`#containers-containers tbody:has(tr[data-row-name="${C}"])`);
const menu = async item => { await crow.locator('.pf-v6-c-table__action button').click(); await f.getByRole('menuitem', { name: item, exact: true }).click() };
const cstate = async (state, stays = 0) => {
    await crow.locator('.ct-badge-container-' + state).waitFor({ timeout: 60000 });
    await wait(stays);
    if (!await crow.locator('.ct-badge-container-' + state).count()) throw new Error('it did not stay ' + state);
};
const vm = name => `#machine-${name}-system`;
const up = v => f.locator(v + '-shutdown-button:not([disabled])').waitFor({ timeout: 60000 });
const off = async v => {
    await f.locator(v + '-run:not([disabled])').waitFor({ timeout: 90000 });
    await wait(4000);
    if (!await f.locator(v + '-run').count()) throw new Error('it did not stay off');
};
const kebab = async (v, item) => { await f.click(v + '-action-kebab'); await f.click(`${v}-${item}`); await f.click(`${v}-${item}-confirm`) };
await steps(t, 'guests', {
    'ct-listed': async () => {
        await cstate('exited');
        await crow.getByText('The database of cmtest').waitFor();
        await crow.locator('.pf-v6-c-table__action button').click();
        await f.getByRole('menuitem', { name: 'Start', exact: true }).waitFor();
        for (const name of ['Rename', 'Delete'])
            if (await f.getByRole('menuitem', { name, exact: true }).count()) throw new Error('offers ' + name);
        await shot('ct');
        await t.page.keyboard.press('Escape');
    },
    'ct-start': async () => { await menu('Start'); await cstate('running', 2000) },
    'ct-restart': async () => { await menu('Restart'); await wait(3000); await cstate('running', 2000) },
    'ct-stop': async () => { await menu('Stop'); await cstate('exited', 4000) },
    'ct-force': async () => { await menu('Start'); await cstate('running', 2000); await menu('Force stop'); await cstate('exited', 4000) },
    'vm-listed': async () => {
        await f.locator(vm('cmtest-gvm') + '-run').waitFor({ timeout: 20000 });
        await f.locator(vm('cmtest-gsc') + '-run').waitFor();
        await shot('vms');
        await f.click(vm('cmtest-gvm') + '-name');
        await f.locator(vm('cmtest-gvm') + '-unit').getByText('cmtest-g-vm.service').waitFor({ timeout: 20000 });
        await f.locator(vm('cmtest-gvm') + '-unit-file').getByText('/etc/systemd/system/cmtest-g-vm.service, /etc/cmtest.toml').waitFor();
        if (await f.locator(vm('cmtest-gvm') + '-cpu-edit').count()) throw new Error('offers to change what is not ours');
        await shot('vm');
    },
    'vm-open': async () => { await f.click(vm('cmtest-gvm') + '-name'); await up(vm('cmtest-gvm')) },
    'vm-start': async () => { await f.click(vm('cmtest-gvm') + '-run'); await up(vm('cmtest-gvm')); await wait(3000); await shot('vm-runs') },
    'vm-pause': async () => {
        await f.click(vm('cmtest-gvm') + '-action-kebab'); await f.click(vm('cmtest-gvm') + '-pause');
        await f.locator(vm('cmtest-gvm') + '-state', { hasText: 'Paused' }).waitFor({ timeout: 20000 });
        await f.click(vm('cmtest-gvm') + '-action-kebab'); await f.click(vm('cmtest-gvm') + '-resume');
        await up(vm('cmtest-gvm'));
    },
    'vm-off': async () => { await f.click(vm('cmtest-gvm') + '-shutdown-button'); await f.click(vm('cmtest-gvm') + '-off-confirm'); await off(vm('cmtest-gvm')) },
    'vm-force': async () => { await f.click(vm('cmtest-gvm') + '-run'); await up(vm('cmtest-gvm')); await wait(2000); await kebab(vm('cmtest-gvm'), 'forceOff'); await off(vm('cmtest-gvm')) },
    'vm-reboot': async () => { await kebab(vm('cmtest-gvm'), 'reboot'); await wait(3000); await up(vm('cmtest-gvm')); await wait(3000) },
    // what was left behind by force would make this start fail
    'vm-again': async () => {
        await f.click(vm('cmtest-gvm') + '-run'); await up(vm('cmtest-gvm')); await wait(5000); await up(vm('cmtest-gvm'));
        if (await f.getByText('could not be started').count()) throw new Error('it did not start at the first attempt');
    },
    'vm-end': async () => { await kebab(vm('cmtest-gvm'), 'forceOff'); await off(vm('cmtest-gvm')) },
    // a guest with an operating system, in a unit that does not say how to shut it down
    'alp-start': async () => { await f.click(vm('cmtest-galp') + '-name'); await f.click(vm('cmtest-galp') + '-run'); await up(vm('cmtest-galp')); await wait(45000) },
    'alp-reboot': async () => {
        await f.click(vm('cmtest-galp') + '-name'); await up(vm('cmtest-galp')); await kebab(vm('cmtest-galp'), 'reboot');
        await f.locator(vm('cmtest-galp') + '-shutdown-button[disabled]').waitFor({ timeout: 10000 });
        await f.locator(vm('cmtest-galp') + '-shutdown-button:not([disabled])').waitFor({ timeout: 360000 }); await wait(45000);
        if (await f.getByText('could not be rebooted').count()) throw new Error('it could not be rebooted');
    },
    // the page goes away right after this
    'alp-leave': async () => {
        await f.click(vm('cmtest-galp') + '-name'); await up(vm('cmtest-galp')); await kebab(vm('cmtest-galp'), 'reboot');
        await f.locator(vm('cmtest-galp') + '-shutdown-button[disabled]').waitFor({ timeout: 10000 }); await wait(1500);
    },
    'alp-off': async () => {
        await f.click(vm('cmtest-galp') + '-name'); await up(vm('cmtest-galp'));
        await f.click(vm('cmtest-galp') + '-shutdown-button'); await f.click(vm('cmtest-galp') + '-off-confirm');
        await f.locator(vm('cmtest-galp') + '-run:not([disabled])').waitFor({ timeout: 360000 }); await wait(15000);
        if (!await f.locator(vm('cmtest-galp') + '-run').count()) throw new Error('it did not stay off');
    },
    'vm-scope': async () => {
        await f.click(vm('cmtest-gsc') + '-run'); await up(vm('cmtest-gsc')); await wait(2000);
        await f.click(vm('cmtest-gsc') + '-action-kebab'); await f.locator(vm('cmtest-gsc') + '-pause').waitFor({ timeout: 10000 });
        await t.page.keyboard.press('Escape');
    },
    // nothing in it hears the power button
    'vm-cancel': async () => {
        await up(vm('cmtest-gsc')); await kebab(vm('cmtest-gsc'), 'reboot');
        await f.locator(vm('cmtest-gsc') + '-shutdown-button[disabled]').waitFor({ timeout: 10000 }); await wait(4000);
        await kebab(vm('cmtest-gsc'), 'forceOff'); await off(vm('cmtest-gsc'));
        if (await f.getByText('could not be rebooted').count()) throw new Error('the reboot that was cancelled is reported');
    },
});
