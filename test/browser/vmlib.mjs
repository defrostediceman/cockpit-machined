// What the scripts for the virtual machines page share, and what they need from whoever runs them:
//   CMTEST_IMAGE_URL  where the test host can download a disk image (qcow2) of a system that boots, over http or https
//   CMTEST_IMAGE      the path of such an image on the test host
//   CMTEST_ISO        the path of an installer ISO on the test host
//   CMTEST_SSH_KEY    a public SSH key for the root of new virtual machines; none without it
export const D = '#create-vm-dialog';
export const id = n => `#machine-${n}-system`;
export const sshKey = process.env.CMTEST_SSH_KEY || '';
// How long a guest may take to boot or shut down: two to four times as long on CI runners as on a
// desktop.  A shutdown while it boots waits for the page to press the power button again, for 5 minutes.
export const GUEST = 360000;

// A setting that a script cannot do without
export function need(name) {
    if (!process.env[name]) {
        console.log(`${name} is not set; see vmlib.mjs for what it is`);
        process.exit(2);
    }
    return process.env[name];
}

export const state = (f, m, s, t = 90000) => f.locator(id(m) + '-state', { hasText: s }).waitFor({ timeout: t });
// Click a switch once it stays in its place: its input is hidden, and what loads above it moves it
export const flip = (f, input) => f.locator('.pf-v6-c-switch', { has: f.locator(input) }).click({ timeout: 15000 });
export const dialogGone = (f, t) => f.locator(D).waitFor({ state: 'detached', timeout: t });

// Pick a file of the host in the dialog for a new virtual machine
export async function pick(f, path) {
    const input = f.locator(D + ' .pf-v6-c-text-input-group__text-input, ' + D + ' [role=combobox]').first();
    await input.fill(path);
    await f.locator('[role=option]:not([disabled])', { hasText: path.split('/').pop() }).first().click({ timeout: 15000 });
}

// Leave a change to a running machine for its next start
export async function later(f) {
    await f.click('#restart-dialog-later');
    await f.locator('#restart-dialog').waitFor({ state: 'detached', timeout: 10000 });
}

// Shut a machine down, and start it again
export async function restart(page, f, n) {
    const K = id(n);
    await f.click(K + '-shutdown-button');
    await f.click(K + '-off-confirm');
    await f.locator(K + '-run:not([disabled])').waitFor({ timeout: GUEST });
    await page.waitForTimeout(2000);
    await f.click(K + '-run');
    await state(f, n, 'Running', 120000);
}

// Force a machine off when it runs, and delete it
export async function remove(page, f, n) {
    const K = id(n);
    // whether it runs is only known once the page shows the machine
    await f.locator(K + '-state').waitFor({ timeout: 30000 });
    if (await f.locator(K + '-shutdown-button').count()) {
        await f.click(K + '-action-kebab');
        await f.click(K + '-forceOff');
        await f.click(K + '-forceOff-confirm');
        await f.locator(K + '-run:not([disabled])').waitFor({ timeout: 60000 });
        // the page takes a moment more to take in that the machine is off
        await page.waitForTimeout(3000);
    }
    await f.click(K + '-action-kebab');
    await f.click(K + '-delete');
    await f.click(K + '-delete-delete-confirm');
    await f.locator('#import-existing-vm').waitFor({ timeout: 60000 });
    await f.locator(K + '-state').waitFor({ state: 'detached', timeout: 60000 });
    // it leaves the list with its image, and the page then deletes what belongs to it
    await page.waitForTimeout(3000);
}
