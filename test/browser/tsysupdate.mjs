// The system of a host that systemd-sysupdate updates.  just vm-check makes one: version 1 runs, and a server has
// the newer ones.
// Steps (CMTEST_STEPS): look current error update restart again notstarted only limited none
import { runShown, start, steps } from './lib.mjs';
const t = await start('system-image', { superuser: process.env.CMTEST_STEPS != 'limited' });
const { f } = t;
const is = (version, state) => f.locator(`#sysupdate tr[data-version="${version}"][data-state="${state}"]`).waitFor({ timeout: 40000 });
const gone = l => l.waitFor({ state: 'detached', timeout: 20000 });
const shot = name => t.shot('sysupdate-' + name);
const check = async text => { await f.click('#sysupdate-check'); await f.locator('#sysupdate-found', { hasText: text }).waitFor({ timeout: 60000 }) };
const update = async version => { await check(`Version ${version} is available`); await shot('found'); return await runShown(f, f.locator('#sysupdate-found')) };
const installed = async version => {
    await is(version, 'installed');
    await f.locator('#sysupdate-next', { hasText: `to use version ${version}` }).waitFor({ timeout: 5000 });
    await f.locator('#sysupdate-restart').waitFor({ timeout: 5000 });
};
await steps(t, 'sysupdate', {
    // on a host with bootc, whose versions are shown first
    look: async () => {
        await is(1, 'booted');
        await f.locator('#system-image-versions').waitFor({ timeout: 5000 });
        if (await f.locator('#sysupdate-restart').count())
            throw new Error('nothing waits for a restart');
        await shot('look');
    },
    current: () => check('No newer version is available'),
    error: async () => {
        await f.locator('#sysupdate-check:enabled').click();
        await f.locator('#sysupdate-error', { hasText: 'The check for updates failed' }).waitFor({ timeout: 60000 });
        await shot('error');
        return await f.locator('#sysupdate-error').innerText();
    },
    update: async () => {
        const command = await update(2);
        await installed(2);
        await check('No newer version is available');
        await shot('installed');
        return command;
    },
    restart: async () => {
        await f.click('#sysupdate-restart');
        const dialog = f.locator('#system-image-restart-dialog', { hasText: 'The host starts with version 2' });
        await dialog.waitFor({ timeout: 5000 });
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await gone(dialog);
    },
    // over what a failed one left
    again: async () => { await is(3, 'incomplete'); const command = await update(3); await installed(3); return command },
    // the boot loader has used up the tries of version 3
    notstarted: async () => {
        await is(3, 'failed');
        if (await f.locator('#sysupdate-restart').count())
            throw new Error('a version that does not start waits for a restart');
        await shot('notstarted');
    },
    // a host without bootc
    only: async () => {
        await is(1, 'booted');
        if (await f.locator('#system-image-versions').count())
            throw new Error('versions of bootc on a host without it');
        await shot('only');
    },
    limited: () => f.getByText('Administrative access is needed to see the system image').waitFor({ timeout: 20000 }),
    // neither bootc nor definitions
    none: () => f.getByText('The host has no system image').waitFor({ timeout: 20000 }),
}, 'look');
