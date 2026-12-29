// Downloads of images that go on when the page is closed, and are on the page again when it is opened.
// just vm-check holds the lock of downloads from the host, so that they wait while the page goes away.
// Steps (CMTEST_STEPS): start waiting cancel look delete
import { hostHas, start, steps } from './lib.mjs';
const t = await start('machined/containers');
const { f } = t;
const IMG = 'cmtest-bg'; const SLOW = 'cmtest-slow';
const irow = n => f.locator(`#containers-images tbody:has(tr[data-row-name="${n}"])`);
const pending = n => f.locator('.download-in-progress', { hasText: n });
const showImages = async () => {
    const toggle = f.getByRole('button', { name: /(Show|Hide) images/ });
    await toggle.waitFor({ timeout: 20000 });
    if ((await toggle.innerText()).includes('Show images')) await toggle.click();
};
const download = async (source, name) => {
    await f.click('#image-actions-dropdown');
    await f.click('#image-actions-download');
    await f.fill('#pull-image-dialog-source', source);
    await f.fill('#pull-image-dialog-name', name);
    await f.click('#pull-image-dialog-download');
    await f.locator('#pull-image-dialog').waitFor({ state: 'detached', timeout: 10000 });
    await pending(name).waitFor({ timeout: 10000 });
};

await steps(t, 'pullbg', {
    // two downloads that wait for the lock; the page goes away after this
    start: async () => {
        await download('docker.io/library/alpine:latest', IMG);
        await download('docker.io/library/busybox:latest', SLOW);
        return await f.locator('.download-in-progress').allInnerTexts();
    },
    // a page that is opened again shows them, waiting
    waiting: async () => {
        await pending(IMG).getByText(`Waiting to download ${IMG}`).waitFor({ timeout: 10000 });
        await pending(SLOW).getByText(`Waiting to download ${SLOW}`).waitFor({ timeout: 10000 });
        await t.shot('pullbg-waiting');
        return await f.locator('.download-in-progress').allInnerTexts();
    },
    look: async () => {
        await showImages();
        await irow(IMG).waitFor({ timeout: 20000 });
        await pending(IMG).waitFor({ state: 'detached', timeout: 10000 });
        // the page looks for downloads that have ended every ten seconds
        await hostHas(f, ['test', '!', '-e', '/run/cockpit-machined/downloads/' + IMG]);
        return await irow(IMG).locator('tr').first().innerText();
    },
    cancel: async () => {
        await pending(SLOW).locator('.download-cancel').click();
        await pending(SLOW).waitFor({ state: 'detached', timeout: 20000 });
        return 'cancelled';
    },
    delete: async () => {
        await showImages();
        await irow(IMG).locator('.pf-v6-c-table__action button.pf-v6-c-menu-toggle').click();
        await f.getByRole('menuitem', { name: 'Delete', exact: true }).click();
        await f.click('#btn-img-delete');
        await irow(IMG).waitFor({ state: 'detached', timeout: 30000 });
        return 'deleted';
    },
}, 'start waiting cancel look delete');
