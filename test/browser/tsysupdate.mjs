// The system of a host that systemd-sysupdate updates.  just vm-check makes one: version 1 runs, and a slow server
// has the newer ones.
// Steps (CMTEST_STEPS): look current error cancel update restart failed again notstarted only limited none
import { start, steps } from './lib.mjs';
const t = await start('system-image', { superuser: process.env.CMTEST_STEPS != 'limited' });
const { f } = t;
const is = (version, state) => f.locator(`#sysupdate tr[data-version="${version}"][data-state="${state}"]`).waitFor({ timeout: 40000 });
const gone = l => l.waitFor({ state: 'detached', timeout: 20000 });
const shot = name => t.shot('sysupdate-' + name);
const check = async text => { await f.click('#sysupdate-check'); await f.locator('#sysupdate-found', { hasText: text }).waitFor({ timeout: 60000 }) };
const update = async version => { await check(`Version ${version} is available`); await f.click('#sysupdate-update'); await f.locator('#sysupdate-progress').waitFor({ timeout: 20000 }) };
const installed = async version => {
    await is(version, 'installed');
    await f.locator('#sysupdate-next', { hasText: `Version ${version} is installed` }).waitFor({ timeout: 5000 });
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
    current: () => check('There is no newer version'),
    error: async () => {
        await f.locator('#sysupdate-check:enabled').click();
        await f.locator('#sysupdate-error', { hasText: 'The check for updates failed' }).waitFor({ timeout: 60000 });
        await shot('error');
        return await f.locator('#sysupdate-error').innerText();
    },
    cancel: async () => {
        await update(2);
        await f.locator('#sysupdate-progress', { hasText: /[1-9]\d?%/ }).waitFor({ timeout: 20000 });
        await f.click('#sysupdate-cancel');
        await gone(f.locator('#sysupdate-progress'));
        await is(2, 'incomplete');
        if (await f.locator('#sysupdate-restart').count())
            throw new Error('a part of a version waits for a restart');
        await shot('cancel');
    },
    // over what the cancelled one left, and while the page is loaded again
    update: async () => {
        await update(2);
        await f.evaluate(() => { setTimeout(() => window.location.reload(), 100) });
        await f.locator('#sysupdate-progress').waitFor({ timeout: 20000 });
        await shot('progress');
        await installed(2);
        await check('There is no newer version');
        await shot('installed');
    },
    restart: async () => {
        await f.click('#sysupdate-restart');
        const dialog = f.locator('#system-image-restart-dialog', { hasText: 'The host starts with version 2' });
        await dialog.waitFor({ timeout: 5000 });
        await dialog.getByRole('button', { name: 'Cancel' }).click();
        await gone(dialog);
    },
    failed: async () => {
        await update(3);
        await f.locator('#sysupdate-failed', { hasText: 'does not match expected checksum' }).waitFor({ timeout: 60000 });
        await is(3, 'incomplete');
        await is(1, 'booted');
        await shot('failed');
        await f.locator('#sysupdate-failed .pf-v6-c-alert__action button').click();
        await gone(f.locator('#sysupdate-failed'));
    },
    again: async () => { await update(3); await installed(3) },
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
    limited: () => f.getByText('Administrative access is required').waitFor({ timeout: 20000 }),
    // neither bootc nor definitions
    none: () => f.getByText('This host has no system image').waitFor({ timeout: 20000 }),
}, 'look');
