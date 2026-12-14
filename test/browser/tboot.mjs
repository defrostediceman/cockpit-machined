// A container that boots an operating system, on a private network with a published port
// Steps (CMTEST_STEPS): pull create look.  It needs docker.io, and leaves the container cmtest-b1, which starts
// at boot, and the image cmtest-arch: tforce.mjs deletes the container, and tcontclean.mjs both.
// The waits of fixed length give the container the time to boot: the page does not tell when it has.
import { start, steps } from './lib.mjs';
const t = await start('machined/containers');
const { page, f, shot } = t;
const IMG = 'cmtest-arch'; const C = 'cmtest-b1';
const crow = n => f.locator(`#containers-containers tbody:has(tr[data-row-name="${n}"])`);
const irow = n => f.locator(`#containers-images tbody:has(tr[data-row-name="${n}"])`);
await steps(t, 'boot', {
    pull: async () => {
        if (!await f.getByText('1 image total').count()) {
            await f.click('#image-actions-dropdown'); await f.click('#image-actions-download');
            await f.fill('#pull-image-dialog-source', 'docker.io/library/archlinux:latest');
            await f.fill('#pull-image-dialog-name', IMG);
            await f.click('#pull-image-dialog-download');
            await f.getByText('1 image total').waitFor({ timeout: 100000 });
        }
        await f.getByRole('button', { name: 'Show images' }).click();
        return await irow(IMG).innerText();
    },
    create: async () => {
        await irow(IMG).getByRole('button', { name: 'Create container' }).click();
        await f.fill('#run-image-dialog-name', C);
        const preset = await f.inputValue('#run-image-dialog-command');
        await f.fill('#run-image-dialog-command', '');
        // CMTEST_BRIDGE is a bridge of the host to put the container on
        await f.selectOption('#run-image-dialog-network', process.env.CMTEST_BRIDGE ? 'bridge:' + process.env.CMTEST_BRIDGE : 'veth');
        await f.selectOption('#run-image-dialog-restart-policy', 'always');
        await f.getByRole('tab', { name: 'Integration' }).click();
        await f.getByRole('button', { name: 'Add port mapping' }).click();
        await f.fill('#run-image-dialog-publish-0-host-port', '18080');
        await f.fill('#run-image-dialog-publish-0-container-port', '80');
        await shot('boot-create');
        await f.click('#create-image-create-run-btn');
        await f.locator('#run-image-dialog').waitFor({ state: 'detached', timeout: 60000 });
        await crow(C).locator('.ct-badge-container-running').waitFor({ timeout: 60000 });
        return 'preset: ' + preset;
    },
    look: async () => {
        await crow(C).locator('.pf-v6-c-table__toggle button').click();
        await page.waitForTimeout(8000);
        const d = await crow(C).innerText();
        await crow(C).getByRole('tab', { name: 'Console' }).click(); await page.waitForTimeout(4000);
        await crow(C).locator('.container-console').click(); await page.keyboard.type('ps -e | head -5; ip -br a\n'); await page.waitForTimeout(2500);
        await shot('boot-console');
        return d;
    },
});
