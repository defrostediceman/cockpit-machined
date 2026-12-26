// The Backups page: set up, back up and restore the virtual machine cmtest-alp, which is shut off.
// Steps (CMTEST_STEPS): setup missing run restore delete off
import { start, steps } from './lib.mjs';
const t = await start('machined/backups');
const { page, f, shot } = t;
const D = '#backups-settings';
const PLACE = '/var/tmp/cmtest-backup';
const row = f.locator('#backups-list tbody', { has: f.locator('[data-row-name="cmtest-alp"]') }).first();
const gone = (dialog, timeout = 60000) => f.locator(dialog).waitFor({ state: 'detached', timeout });
const health = (text, timeout = 180000) => f.locator('#backups-health', { hasText: text }).waitFor({ timeout });
const open = async () => {
    if (await row.locator('.backups-restore-button').count() == 0)
        await row.locator('.pf-v6-c-table__toggle button').click();
    await row.locator('.backups-restore-button').first()
            .waitFor({ timeout: 30000 });
};

await steps(t, 'backups', {
    setup: async () => {
        await f.getByRole('button', { name: 'Set up backups' }).click();
        await f.fill('#backups-repository', PLACE);
        await f.locator(D + '-apply[disabled]').waitFor({ timeout: 5000 });
        const password = await f.locator('#backups-password').innerText();
        await f.check('#backups-stored');
        await shot('backups-setup');
        await f.click(D + '-apply');
        await gone(D);
        await health('No backup has been made yet');
        await f.locator('#backups-same-disk').waitFor({ timeout: 10000 });
        await f.locator('#backups-list', { hasText: 'Every day at 02:00' }).waitFor({ timeout: 10000 });
        if (!/^([a-z2-9]{8}-){3}[a-z2-9]{8}$/.test(password))
            throw new Error('no password was generated');
    },
    // another place is only used when it is there
    missing: async () => {
        await f.click('#backups-change');
        await f.fill('#backups-repository', '/var/tmp/cmtest-nothing');
        await f.check('#backups-existing');
        await f.fill('#backups-typed', 'x');
        await f.click(D + '-apply');
        await f.locator(D, { hasText: 'There are no backups at this place' }).waitFor({ timeout: 30000 });
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(D);
    },
    run: async () => {
        await row.locator('.backups-run-button').click();
        await row.locator('.pf-v6-c-label', { hasText: 'Good' }).waitFor({ timeout: 180000 });
        await health(/All virtual machines were backed up|Not all virtual machines have a backup/);
        await open();
        await shot('backups');
        return await row.innerText();
    },
    restore: async () => {
        await open();
        await row.locator('.backups-restore-button').first()
                .click();
        const name = await f.inputValue('#backups-restore-name');
        await f.fill('#backups-restore-name', 'cmtest-alp');
        await f.locator('#backups-restore-apply[disabled]').waitFor({ timeout: 5000 });
        await f.fill('#backups-restore-name', 'cmtest-rst');
        await f.locator('#backups-restore-apply:not([disabled])').waitFor({ timeout: 60000 });
        // the original is on this host, so both would start at boot
        await f.locator('#backups-restore-left-out', { hasText: 'MAC addresses, which are replaced' }).waitFor({ timeout: 10000 });
        await f.locator('#backups-restore-autostart:not(:checked)').waitFor({ timeout: 10000 });
        await f.check('#backups-restore-autostart');
        await shot('backups-restore');
        await f.click('#backups-restore-apply');
        await gone('#backups-restore', 300000);
        return name;
    },
    delete: async () => {
        await open();
        const buttons = row.locator('.backups-delete-button');
        const count = await buttons.count();
        await buttons.first().click();
        await f.click('#backups-delete-apply');
        await gone('#backups-delete');
        for (let i = 0; await buttons.count() == count && i < 60; i++)
            await page.waitForTimeout(500);
        if (await buttons.count() != count - 1)
            throw new Error('the backup is still in the list');
    },
    off: async () => {
        // nothing listens there, and the address is not shown
        await f.click('#notifications-change');
        await f.fill('#notifications-address', 'http://127.0.0.1:9/cmtest-topic');
        await f.fill('#notifications-token', 'cmtest-token');
        await f.click('#notifications-settings-apply');
        await gone('#notifications-settings');
        await f.locator('#notifications', { hasText: 'Reported to 127.0.0.1, with an access token' }).waitFor({ timeout: 10000 });
        await f.click('#notifications-test');
        await f.locator('#notifications-result', { hasText: 'The test message could not be sent' }).waitFor({ timeout: 30000 });
        await shot('backups-notifications');
        if (/cmtest-to/.test(await f.locator('#notifications').innerText()))
            throw new Error('the card shows the address or the token');
        await f.click('#notifications-turn-off');
        await f.click('#notifications-off-apply');
        await gone('#notifications-off');
        await f.locator('#notifications', { hasText: 'Off. A failed backup' }).waitFor({ timeout: 10000 });
        await f.click('#backups-turn-off');
        await f.click('#backups-off-apply');
        await gone('#backups-off');
        await f.getByRole('button', { name: 'Set up backups' }).waitFor({ timeout: 30000 });
    },
}, 'setup missing run restore delete off');
