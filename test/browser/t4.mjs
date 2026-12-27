// The list and the details of machines.  Needs a virtual machine cmtest-vm and a container cmtest-ct, both shut off.
import { start, steps } from './lib.mjs';
import { flip } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const V = '#machine-cmtest-vm-system'; const C = '#machine-cmtest-ct-system';
const state = (m, s, t = 90000) => f.locator(m + '-state', { hasText: s }).waitFor({ timeout: t });
const kebab = async (m, i) => { await f.click(m + '-action-kebab'); await f.click(m + '-' + i) };
await steps(t, 't4', {
    'off-list': async () => { await state(V, 'Shut off'); await state(C, 'Shut off') },
    'run-vm': async () => { await f.click(V + '-run'); await state(V, 'Running'); await f.locator(V + '-shutdown-button:not([disabled])').waitFor({ timeout: 120000 }) },
    'run-ct': async () => { await f.click(C + '-run'); await state(C, 'Running'); await shot('list') },
    filter: async () => { await f.fill('#text-search', 'zzz'); await f.getByText('No VM matches the filter').waitFor({ timeout: 5000 }); await f.fill('#text-search', '') },
    pause: async () => { await kebab(V, 'pause'); await state(V, 'Paused', 20000) },
    resume: async () => { await kebab(V, 'resume'); await state(V, 'Running', 20000) },
    'shutdown-dialog': async () => { await f.click(V + '-shutdown-button'); await f.locator(V + '-off-confirm').waitFor(); await shot('dialog'); await f.getByRole('button', { name: 'Cancel' }).click() },
    'vm-details': async () => { await f.click(V + '-name'); await f.locator('.xterm').waitFor({ timeout: 15000 }); await shot('vm') },
    autostart: async () => {
        const sw = f.locator(V + '-autostart-switch');
        if (await sw.isChecked()) throw new Error('already on');
        await flip(f, V + '-autostart-switch');
        await f.locator(V + '-autostart-switch:checked').waitFor({ state: 'attached', timeout: 15000 });
        await flip(f, V + '-autostart-switch');
        await f.locator(V + '-autostart-switch:not(:checked)').waitFor({ state: 'attached', timeout: 15000 });
    },
    // a guest takes its time to go down and to come up again, and the page shows it as running all along
    reboot: async () => { await kebab(V, 'reboot'); await f.click(V + '-reboot-confirm'); await page.waitForTimeout(20000); await state(V, 'Running') },
    'shut-down-vm': async () => { await f.click(V + '-shutdown-button'); await f.click(V + '-off-confirm'); await state(V, 'Shut off', 60000); await shot('vm-off') },
    'ct-shell': async () => { await f.click('.machines-listing-breadcrumb a'); await f.click(C + '-name'); await f.click(C + '-consoles-connect'); await f.locator('.xterm').waitFor(); await shot('ct') },
    'force-off-ct': async () => { await kebab(C, 'forceOff'); await f.click(C + '-forceOff-confirm'); await state(C, 'Shut off') },
    'clone-delete-ct': async () => {
        await kebab(C, 'clone');
        await f.fill('#machine-clone-name', 'cmtest-copy');
        await f.click('#machine-clone-confirm');
        await f.locator('#machine-clone-dialog').waitFor({ state: 'detached', timeout: 300000 });
        await f.click('.machines-listing-breadcrumb a');
        const K = '#machine-cmtest-copy-system';
        await state(K, 'Shut off');
        await kebab(K, 'delete');
        await f.click(K + '-delete-delete-confirm');
        await f.locator(K + '-state').waitFor({ state: 'detached', timeout: 90000 });
    },
});
