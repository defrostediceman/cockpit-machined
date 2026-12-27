// The page for the image of a bootc host.  Needs a host with a newer image to update to; just vm-check puts
// stand-ins for bootc and skopeo there, so that none has to be downloaded.
// Steps (CMTEST_STEPS): look current error update restart rollback stay previous auto etc etcnext etcreal etcrealnext fs fsroot fsetc fsusr fshotfix limited
import { hostHas, runShown, start, steps } from './lib.mjs';
const t = await start('system-image', { superuser: process.env.CMTEST_STEPS != 'limited' });
const { f, page } = t;
const row = id => f.locator(`tr[data-row-id="${id}"]`);
const has = (id, text) => row(id).getByText(text, { exact: true }).waitFor({ timeout: 20000 });
const gone = l => l.waitFor({ state: 'detached', timeout: 20000 });
const shot = name => t.shot('sysimage-' + name);
const check = async text => { await f.click('#system-image-check'); await f.locator('#system-image-found', { hasText: text }).waitFor({ timeout: 60000 }) };
const etcFile = path => f.locator('#system-image-etc tbody').filter({ has: f.locator(`tr[data-file="${path}"]`) });
const etcIs = async (path, ...labels) => { for (const l of labels) await etcFile(path).getByText(l, { exact: true }).waitFor({ timeout: 30000 }); };
const etcOpen = async path => { await etcFile(path).locator('button').first().click(); return etcFile(path).locator('.system-image-etc-details') };
const fsIs = (path, text) => f.locator(`#system-image-filesystems tr[data-directory="${path}"]`).getByText(text).first().waitFor({ timeout: 40000 });
const timer = 'bootc-fetch-apply-updates.timer';
await steps(t, 'sysimage', {
    look: async () => {
        await has('booted', 'Booted');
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
    update: async () => {
        await check('An update is available');
        await shot('update');
        const command = await runShown(f, f.locator('#system-image-found'));
        await row('staged').waitFor({ timeout: 900000 });
        await has('staged', 'Staged');
        await has('staged', 'Next restart');
        await f.locator('#system-image-restart').waitFor({ timeout: 5000 });
        await shot('staged');
        await check('starts with the next restart');
        return command;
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
        await f.locator('#system-image-rollback', { hasText: 'changes made there since that version ran are not carried over' }).waitFor({ timeout: 5000 });
        await shot('rollback');
        const command = await runShown(f, f.locator('#system-image-rollback'));
        await row('rollback').getByText('Next restart').waitFor({ timeout: 40000 });
        await gone(row('staged'));
        await f.locator('#system-image-restart').waitFor({ timeout: 5000 });
        return command;
    },
    stay: async () => {
        await f.locator('#system-image-rollback', { hasText: 'keep the booted version' }).waitFor({ timeout: 5000 });
        await runShown(f, f.locator('#system-image-rollback'));
        await row('booted').getByText('Next restart').waitFor({ timeout: 40000 });
        await gone(f.locator('#system-image-restart'));
    },
    previous: async () => { await f.locator('#system-image-not-started').waitFor({ timeout: 20000 }); await check('already on this host'); await shot('previous') },
    auto: async () => {
        const change = f.locator('#system-image-auto-change');
        const flip = async (from, to) => {
            await change.filter({ hasText: from }).waitFor({ timeout: 40000 });
            const command = await runShown(f, change);
            await change.filter({ hasText: to }).waitFor({ timeout: 40000 });
            return command;
        };
        const on = () => flip('to turn them on', 'to turn them off');
        const off = async () => { const c = await flip('to turn them off', 'to turn them on'); await hostHas(f, ['sh', '-c', `! systemctl -q is-active ${timer} && ! systemctl -q is-enabled ${timer}`]); return c };
        await change.waitFor({ timeout: 20000 });
        if ((await change.innerText()).includes('to turn them off'))
            await off();
        await change.filter({ hasText: 'restart the host without asking' }).waitFor({ timeout: 5000 });
        const commands = [await on()];
        await hostHas(f, ['systemctl', '-q', 'is-active', timer]);
        await f.locator('#system-image-auto-state', { hasText: 'Next update' }).waitFor({ timeout: 20000 });
        await shot('auto');
        return [...commands, await off()].join('\n');
    },
    etc: async () => {
        await etcIs('/etc/cmtest/dogfood', 'Modified', 'Image change not applied');
        await etcIs('/etc/cmtest/later', 'Modified');
        await etcIs('/etc/cmtest/added', 'Added');
        await etcIs('/etc/cmtest/removed', 'Removed');
        await f.locator('#system-image-etc-not-applied', { hasText: 'to 1 file in the booted image was not applied' }).waitFor({ timeout: 5000 });
        const details = await etcOpen('/etc/cmtest/dogfood');
        await details.locator('[data-difference="host"]', { hasText: '-from image 2' }).waitFor({ timeout: 20000 });
        await details.locator('[data-difference="update"]', { hasText: '+from image 2' }).waitFor({ timeout: 20000 });
        for (const file of ['secret', 'private/file'])
            await (await etcOpen('/etc/cmtest/' + file)).getByText('The content is not shown').waitFor({ timeout: 20000 });
        if (await f.getByText('do not show this').count())
            throw new Error('a file that only root can read was shown');
        await shot('etc');
        await gone(etcFile('/etc/ssh/ssh_host_cmtest_key'));
        await f.click('#system-image-etc-expected');
        await etcIs('/etc/ssh/ssh_host_cmtest_key', 'Added');
        await f.click('#system-image-etc-expected');
    },
    etcnext: async () => {
        await etcIs('/etc/cmtest/later', 'Modified', 'Staged change will not be applied');
        await f.locator('#system-image-etc-not-applied-next').waitFor({ timeout: 5000 });
        await (await etcOpen('/etc/cmtest/later')).locator('[data-difference="nextUpdate"]', { hasText: '+from image 3' }).waitFor({ timeout: 20000 });
        await shot('etcnext');
    },
    // a host with a staged version for real, and a file that was modified on it
    etcrealnext: async () => {
        await etcIs('/etc/cmtest-dogfood', 'Modified', 'Staged change will not be applied');
        await (await etcOpen('/etc/cmtest-dogfood')).locator('[data-difference="nextUpdate"]', { hasText: '+2' }).waitFor({ timeout: 20000 });
        return await f.locator('#system-image-etc-not-applied-next').innerText();
    },
    // a host that was updated for real, with a file that was modified on it before
    etcreal: async () => {
        await etcIs('/etc/cmtest-dogfood', 'Modified', 'Image change not applied');
        const details = await etcOpen('/etc/cmtest-dogfood');
        await details.locator('[data-difference="host"]', { hasText: '+mine' }).waitFor({ timeout: 20000 });
        await details.locator('[data-difference="update"]', { hasText: '+2' }).waitFor({ timeout: 20000 });
        await shot('etcreal');
        await f.click('#system-image-etc-expected');
        return await f.locator('#system-image-etc table').innerText();
    },
    fs: async () => {
        await fsIs('/', 'Read-only');
        await fsIs('/etc', 'Persistent');
        await fsIs('/var', 'Persistent');
        return await f.locator('#system-image-filesystems table').innerText();
    },
    // a host with root.transient
    fsroot: async () => {
        await fsIs('/', 'Transient');
        await fsIs('/usr', 'Transient');
        await fsIs('/etc', 'Persistent');
        await shot('fsroot');
        return await f.locator('#system-image-filesystems table').innerText();
    },
    // a host with etc.transient and systemd.volatile=state
    fsetc: async () => {
        await fsIs('/', 'Read-only');
        await fsIs('/etc', 'Transient');
        await fsIs('/var', 'Volatile');
        await f.locator('#system-image-etc-note', { hasText: 'lost with the next restart' }).waitFor({ timeout: 20000 });
        await shot('fsetc');
        return await f.locator('#system-image-filesystems table').innerText();
    },
    // after "bootc usr-overlay", and after "ostree admin unlock --hotfix"
    fsusr: async () => { await fsIs('/usr', 'Transient'); await fsIs('/usr', 'lost with the next restart'); await f.locator('#system-image-overlay', { hasText: 'until the next restart' }).waitFor({ timeout: 5000 }); await shot('fsusr') },
    fshotfix: async () => { await fsIs('/usr', 'Persistent'); await fsIs('/usr', 'lost with the next update'); await f.locator('#system-image-overlay', { hasText: 'for a hotfix' }).waitFor({ timeout: 5000 }); await shot('fshotfix') },
    limited: async () => { await f.getByText('Administrative access is required').waitFor({ timeout: 20000 }); await shot('limited') },
}, 'look');
