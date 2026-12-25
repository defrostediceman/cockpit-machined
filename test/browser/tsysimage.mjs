// The page for the image of a bootc host.  Needs a host with a newer image to update to; just vm-check puts
// stand-ins for bootc and skopeo there, so that none has to be downloaded.
// Steps (CMTEST_STEPS): look current error cancel update during restart rollback stay previous failed nochange auto autoskip limited
import { hostHas, start, steps } from './lib.mjs';
const t = await start('system-image', { superuser: process.env.CMTEST_STEPS != 'limited' });
const { f, page } = t;
const row = id => f.locator(`tr[data-row-id="${id}"]`);
const has = (id, text) => row(id).getByText(text, { exact: true }).waitFor({ timeout: 20000 });
const gone = l => l.waitFor({ state: 'detached', timeout: 20000 });
const shot = name => t.shot('sysimage-' + name);
const check = async text => { await f.click('#system-image-check'); await f.locator('#system-image-found', { hasText: text }).waitFor({ timeout: 60000 }) };
const timer = 'bootc-fetch-apply-updates.timer';
await steps(t, 'sysimage', {
    look: async () => {
        await has('booted', 'Running');
        await has('booted', 'Next restart');
        await shot('look');
        return await row('booted').innerText();
    },
    current: async () => { await check('This host is up to date'); await shot('current') },
    error: async () => {
        await f.click('#system-image-check');
        await f.locator('#system-image-error', { hasText: 'The check for updates failed' }).waitFor({ timeout: 60000 });
        await shot('error');
        return await f.locator('#system-image-error').innerText();
    },
    cancel: async () => {
        await check('An update is available');
        await f.click('#system-image-update');
        await f.locator('#system-image-progress').waitFor({ timeout: 20000 });
        await f.click('#system-image-cancel');
        await gone(f.locator('#system-image-progress'));
        if (await row('staged').count() || await f.locator('#system-image-failed').count())
            throw new Error('the cancelled update left something');
    },
    update: async () => {
        await check('An update is available');
        await f.click('#system-image-update');
        await f.locator('#system-image-progress').waitFor({ timeout: 20000 });
        await shot('progress');
        await row('staged').waitFor({ timeout: 900000 });
        await has('staged', 'New');
        await has('staged', 'Next restart');
        await f.locator('#system-image-restart').waitFor({ timeout: 5000 });
        await shot('staged');
        await check('waiting for a restart');
        return await row('staged').innerText();
    },
    // with OSTree, bootc says nothing about the versions until the update has ended
    during: async () => {
        await check('An update is available');
        await f.click('#system-image-update');
        await f.locator('#system-image-progress').waitFor({ timeout: 5000 });
        await f.evaluate(() => { setTimeout(() => window.location.reload(), 100) });
        await f.locator('#system-image-updating #system-image-progress').waitFor({ timeout: 20000 });
        await shot('during');
        await row('staged').waitFor({ timeout: 900000 });
        await has('staged', 'Next restart');
        await check('waiting for a restart');
    },
    restart: async () => {
        await f.click('#system-image-restart');
        await f.locator('#system-image-restart-dialog', { hasText: 'all virtual machines and containers are stopped' }).waitFor({ timeout: 5000 });
        await shot('restart');
        await f.locator('#system-image-restart-dialog').getByRole('button', { name: 'Cancel' }).click();
        await gone(f.locator('#system-image-restart-dialog'));
    },
    // for a host that may go away; the browser goes with it
    restartnow: async () => { await f.click('#system-image-restart'); await f.click('#system-image-restart-dialog-apply'); await page.waitForTimeout(5000); await t.browser.close() },
    rollback: async () => {
        await f.click('#system-image-rollback');
        await f.locator('#system-image-rollback-dialog', { hasText: 'Changes in /etc are not carried over' }).waitFor({ timeout: 5000 });
        await shot('rollback');
        await f.click('#system-image-rollback-dialog-apply');
        await gone(f.locator('#system-image-rollback-dialog'));
        await has('rollback', 'Next restart');
        await gone(row('staged'));
        await f.locator('#system-image-restart').waitFor({ timeout: 5000 });
    },
    stay: async () => { await f.click('#system-image-stay'); await has('booted', 'Next restart'); await gone(f.locator('#system-image-restart')) },
    previous: async () => { await f.locator('#system-image-not-started').waitFor({ timeout: 20000 }); await check('already on this host'); await shot('previous') },
    failed: async () => {
        await check('An update is available');
        await f.click('#system-image-update');
        await f.locator('#system-image-failed', { hasText: 'no space left' }).waitFor({ timeout: 30000 });
        await shot('failed');
        await f.locator('#system-image-failed .pf-v6-c-alert__action button').click();
        await gone(f.locator('#system-image-failed'));
    },
    nochange: async () => {
        await check('An update is available');
        await f.click('#system-image-update');
        await f.locator('#system-image-no-update', { hasText: 'No changes in' }).waitFor({ timeout: 30000 });
        await f.locator('#system-image-no-update .pf-v6-c-alert__action button').click();
        await gone(f.locator('#system-image-no-update'));
    },
    auto: async () => {
        const knob = f.locator('#system-image-auto-switch');
        const flip = () => f.locator('label[for="system-image-auto-switch"]').first().click();
        const off = async () => { await flip(); await hostHas(f, ['sh', '-c', `! systemctl -q is-active ${timer} && ! systemctl -q is-enabled ${timer}`]); await f.locator('#system-image-auto-switch:not(:checked):enabled').waitFor({ timeout: 20000 }) };
        if (await knob.isChecked())
            await off();
        await flip();
        await f.locator('#system-image-auto-dialog', { hasText: 'restarts without asking' }).waitFor({ timeout: 5000 });
        await shot('auto');
        await f.click('#system-image-auto-dialog-apply');
        await hostHas(f, ['systemctl', '-q', 'is-active', timer]);
        await f.locator('#system-image-auto-state', { hasText: 'Next update' }).waitFor({ timeout: 20000 });
        await off();
    },
    // stock bootc on composefs: its timer has a condition that such a host does not meet
    autoskip: async () => {
        const knob = f.locator('#system-image-auto-switch');
        const flip = () => f.locator('label[for="system-image-auto-switch"]').first().click();
        if (await knob.isChecked()) {
            await f.locator('#system-image-auto-state', { hasText: 'Turned on, but not running' }).waitFor({ timeout: 5000 });
            await flip();
            await f.locator('#system-image-auto-switch:not(:checked):enabled').waitFor({ timeout: 20000 });
        }
        await flip();
        await f.click('#system-image-auto-dialog-apply');
        await f.locator('#system-image-auto-dialog', { hasText: 'conditions are not met' }).waitFor({ timeout: 20000 });
        await shot('autoskip');
        await f.locator('#system-image-auto-dialog').getByRole('button', { name: 'Cancel' }).click();
        await f.locator('#system-image-auto-switch:not(:checked):enabled').waitFor({ timeout: 20000 });
    },
    limited: async () => { await f.getByText('Administrative access is required').waitFor({ timeout: 20000 }); await shot('limited') },
}, 'look');
