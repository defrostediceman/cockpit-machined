// The containers page, with an image from docker.io that the test host has to be able to download.
// Steps (CMTEST_STEPS): fetch pull create details netbridge netveth stop start restart forcestop delete imgdelete,
// and shot rename quote repull env fail delbad prune update back updatebad forget (for an image that
// has other layers than the container).  tcontclean.mjs deletes what is left of them.
// The waits of fixed length give a console or a log the time to fill: the page does not tell when they have.
import { hostHas, onHost, start, steps } from './lib.mjs';
const t = await start('machined/containers');
const { page, f } = t;
const IMG = 'cmtest-alpine'; const C = 'cmtest-c1';
const crow = n => f.locator(`#containers-containers tbody:has(tr[data-row-name="${n}"])`);
const irow = n => f.locator(`#containers-images tbody:has(tr[data-row-name="${n}"])`);
const gone = l => l.waitFor({ state: 'detached', timeout: 30000 });
const state = (n, s, t = 60000) => crow(n).locator(`.ct-badge-container-${s}`).waitFor({ timeout: t });
const menu = async (n, item) => { await crow(n).locator('.pf-v6-c-table__action button').click(); await f.getByRole('menuitem', { name: item, exact: true }).click() };
const expand = async n => { if ((await crow(n).locator('.pf-v6-c-table__toggle button').getAttribute('aria-expanded')) != 'true') await crow(n).locator('.pf-v6-c-table__toggle button').click(); };
const tab = async (n, name) => { await crow(n).getByRole('tab', { name }).click(); await page.waitForTimeout(1500) };
// once the card has said which it is
const showImages = async () => { const toggle = f.getByRole('button', { name: /(Show|Hide) images/ }); await toggle.waitFor({ timeout: 20000 }); if ((await toggle.innerText()).includes('Show images')) await toggle.click(); };
const shot = name => t.shot('cont-' + name);
await steps(t, 'cont', {
    shot: async () => { await page.waitForTimeout(1500); await shot('overview'); return (await f.locator('#app').innerText()).slice(0, 400) },
    // a container without an image at hand: the dialog downloads it, and has the command from it
    fetch: async () => {
        const N = 'cmtest-f1';
        await f.click('#containers-containers-create-container-btn');
        await f.fill('#run-image-dialog-name', N);
        await f.fill('#run-image-dialog-source', 'docker.io/library/cmtest-no-such-image');
        await f.click('#create-image-create-run-btn');
        await f.locator('#run-image-dialog').getByText('The container could not be created').waitFor({ timeout: 60000 });
        await shot('fetch-failed');
        await f.fill('#run-image-dialog-source', 'docker.io/library/alpine:latest');
        await f.click('#create-image-create-run-btn');
        await f.locator('#run-image-dialog-progress').waitFor({ timeout: 10000 });
        await shot('fetch');
        await gone(f.locator('#run-image-dialog'));
        await state(N, 'running');
        await expand(N);
        await crow(N).locator('.container-details-basic', { hasText: '/bin/sh' }).waitFor({ timeout: 10000 });

        await menu(N, 'Open console');
        const terminal = f.locator('#container-console-dialog .container-console');
        await terminal.click();
        const out = `/var/lib/machines/${N}.mstack/rw/data/cmtest-console`;
        for (let i = 0; i < 20 && !(await onHost(f, ['test', '-s', out])).ok; i++) {
            await page.keyboard.type('id > /cmtest-console\n');
            await page.waitForTimeout(1000);
        }
        await hostHas(f, ['grep', '-q', 'uid=0', out]);
        await page.keyboard.press('Escape');
        await page.waitForTimeout(500);
        // Tab completes the name and does not leave the terminal
        await page.keyboard.type('cp /cmtest-cons');
        await page.keyboard.press('Tab');
        await page.keyboard.type('/cmtest-copy\n', { delay: 80 });
        await hostHas(f, ['grep', '-q', 'uid=0', out.replace('console', 'copy')]);
        await shot('console-dialog');
        await f.locator('#container-console-dialog').getByRole('button', { name: 'Close' }).click();
        await gone(f.locator('#container-console-dialog'));

        await menu(N, 'Delete'); await f.click('#btn-ctr-delete'); await gone(crow(N));
        await showImages();
        await irow('alpine').locator('.pf-v6-c-table__action button.pf-v6-c-menu-toggle').click();
        await f.getByRole('menuitem', { name: 'Delete', exact: true }).click(); await f.click('#btn-img-delete');
        await gone(irow('alpine'));
    },
    pull: async () => {
        await f.click('#image-actions-dropdown'); await f.click('#image-actions-download');
        await f.fill('#pull-image-dialog-source', 'docker.io/library/alpine:latest');
        await f.fill('#pull-image-dialog-name', IMG);
        await shot('pull-dialog');
        await f.click('#pull-image-dialog-download');
        await f.getByText('1 image total').waitFor({ timeout: 120000 });
        await showImages();
        await irow(IMG).waitFor({ timeout: 10000 });
        return await irow(IMG).innerText();
    },
    create: async () => {
        await showImages();
        await irow(IMG).getByRole('button', { name: 'Create container' }).click();
        await f.fill('#run-image-dialog-name', C);
        const preset = await f.inputValue('#run-image-dialog-command');
        await f.fill('#run-image-dialog-command', '/bin/sh -c "echo hello $FOO; while true; do date; sleep 5; done"');
        await f.click('#run-image-dialog-memory-limit-checkbox');
        await shot('create-details');
        await f.getByRole('tab', { name: 'Integration' }).click();
        await f.getByRole('button', { name: 'Add volume' }).click();
        await f.fill('#run-image-dialog-volume-0-host-path', '/etc/os-release');
        await f.fill('#run-image-dialog-volume-0-container-path', '/host-os-release');
        await f.getByRole('button', { name: 'Add variable' }).click();
        await f.fill('#run-image-dialog-env-0-key', 'FOO');
        await f.fill('#run-image-dialog-env-0-value', 'bar baz');
        await shot('create-integration');
        await f.click('#create-image-create-run-btn');
        await gone(f.locator('#run-image-dialog'));
        await state(C, 'running');
        return 'preset command: ' + preset + ' | ' + (await crow(C).locator('tr').first().innerText());
    },
    details: async () => {
        await expand(C);
        await page.waitForTimeout(6000);
        const d = await crow(C).innerText();
        await shot('details');
        await tab(C, 'Integration'); const i = await crow(C).locator('.container-integration').innerText(); await shot('integration');
        await tab(C, 'Logs'); await page.waitForTimeout(3000); await shot('logs');
        await tab(C, 'Console'); await page.waitForTimeout(3000);
        await crow(C).locator('.container-console').click(); await page.keyboard.type('cat /host-os-release | head -2; echo $FOO; id; grep ^Seccomp /proc/self/status > /cmtest-seccomp\n'); await page.waitForTimeout(2000); await shot('console');
        return d + ' || ' + i;
    },
    netbridge: async () => {
        await expand(C); await tab(C, 'Details');
        await f.click('#container-network-edit-' + C); await f.selectOption('#container-network-dialog-network', 'bridge:cmtest-ctbr');
        await shot('network'); await f.click('#container-network-dialog-save'); await gone(f.locator('#container-network-dialog-network'));
        await f.click('#restart-dialog-later'); await gone(f.locator('#restart-dialog'));
        await crow(C).locator('.container-network', { hasText: 'bridge cmtest-ctbr' }).waitFor({ timeout: 10000 });
        await state(C, 'restart', 10000); await shot('restart-required');
        // nothing is written, and nothing asked, without a change
        await f.click('#container-network-edit-' + C); await f.click('#container-network-dialog-save'); await gone(f.locator('#container-network-dialog-network'));
        if (await f.locator('#restart-dialog').count()) throw new Error('it asks for a restart without a change');
    },
    // it asks for the address after it was started
    address: async () => { await expand(C); await tab(C, 'Details'); await crow(C).getByText(/^10\.67\.0\.\d+$/).waitFor({ timeout: 30000 }); await shot('address') },
    fixed: async () => {
        await expand(C); await tab(C, 'Details');
        await f.click('#container-network-edit-' + C);
        await f.fill('#container-network-dialog-address', '10.67.0.7');
        await f.fill('#container-network-dialog-gateway', '10.67.0.1');
        await f.fill('#container-network-dialog-dns', '10.67.0.54');
        await f.click('#container-network-dialog-save');
        await f.getByText('The IP address needs a prefix length').waitFor({ timeout: 10000 });
        await f.fill('#container-network-dialog-address', '10.67.0.7/24');
        await shot('fixed');
        await f.click('#container-network-dialog-save'); await gone(f.locator('#container-network-dialog-network'));
        await shot('restart'); await f.click('#restart-dialog-now');
        await crow(C).getByText('10.67.0.7', { exact: true }).waitFor({ timeout: 60000 });
        await gone(crow(C).locator('.ct-badge-container-restart'));
    },
    netveth: async () => {
        await expand(C); await tab(C, 'Details');
        await f.click('#container-network-edit-' + C); await f.selectOption('#container-network-dialog-network', 'veth');
        await f.click('#container-network-dialog-save'); await gone(f.locator('#container-network-dialog-network'));
        await f.click('#restart-dialog-later'); await gone(f.locator('#restart-dialog'));
        await crow(C).locator('.container-network', { hasText: 'link to the host' }).waitFor({ timeout: 10000 });
    },
    stop: async () => { await menu(C, 'Stop'); await state(C, 'exited', 40000) },
    start: async () => { await menu(C, 'Start'); await state(C, 'running') },
    restart: async () => { const a = await crow(C).locator('tr').first().getAttribute('data-started-at'); await menu(C, 'Force restart'); await page.waitForTimeout(8000); await state(C, 'running'); return a + ' -> ' + await crow(C).locator('tr').first().getAttribute('data-started-at') },
    update: async () => {
        await crow(C).locator('.ct-badge-container-outdated').waitFor({ timeout: 30000 });
        await menu(C, 'Update'); await f.locator('#container-version-dialog', { hasText: '/host-os-release' }).waitFor({ timeout: 5000 }); await shot('update');
        await f.click('#btn-ctr-version'); await gone(crow(C).locator('.ct-badge-container-outdated')); await state(C, 'running');
    },
    back: async () => { await menu(C, 'Go back to previous version'); await shot('back'); await f.click('#btn-ctr-version'); await crow(C).locator('.ct-badge-container-outdated').waitFor({ timeout: 60000 }); await state(C, 'running') },
    updatebad: async () => { await menu(C, 'Update'); await f.click('#btn-ctr-version'); await f.getByText('could not be updated').waitFor({ timeout: 90000 }); await f.getByText('show more').click(); await f.getByText('did not keep running').waitFor({ timeout: 5000 }); await shot('update-undone'); await state(C, 'running') },
    forget: async () => { await menu(C, 'Delete previous version'); await f.click('#btn-ctr-version'); await gone(f.locator('#container-version-dialog')); await gone(crow(C).locator('.container-busy')); await crow(C).locator('.pf-v6-c-table__action button').click(); await f.getByRole('menuitem', { name: 'Delete', exact: true }).waitFor({ timeout: 5000 }); if (await f.getByRole('menuitem', { name: 'Delete previous version' }).count()) throw new Error('the previous version is still offered'); await page.keyboard.press('Escape') },
    forcestop: async () => { await menu(C, 'Force stop'); await state(C, 'exited', 20000) },
    rename: async () => { await menu(C, 'Rename'); await f.fill('#rename-dialog-container-name', C + 'b'); await f.click('#btn-rename-dialog-container'); await crow(C + 'b').waitFor({ timeout: 20000 }); await menu(C + 'b', 'Rename'); await f.fill('#rename-dialog-container-name', C); await f.click('#btn-rename-dialog-container'); await crow(C).waitFor({ timeout: 20000 }) },
    delete: async () => { await menu(C, 'Delete'); await shot('delete'); await f.click('#btn-ctr-delete'); await gone(crow(C)) },
    quote: async () => {
        await showImages();
        await irow(IMG).getByRole('button', { name: 'Create container' }).click();
        await f.fill('#run-image-dialog-name', 'cmtest-q2');
        await f.fill('#run-image-dialog-command', `/bin/sh -c 'echo "dq" J=$J K=$K; sleep 600'`);
        await f.getByRole('tab', { name: 'Integration' }).click();
        await f.getByRole('button', { name: 'Add variable' }).click();
        await f.fill('#run-image-dialog-env-0-key', 'J');
        await f.fill('#run-image-dialog-env-0-value', `{"a":1} it's`);
        await f.getByRole('button', { name: 'Add variable' }).click();
        await f.fill('#run-image-dialog-env-1-key', 'K');
        await f.fill('#run-image-dialog-env-1-value', 'back\\slash');
        await f.click('#create-image-create-run-btn');
        await gone(f.locator('#run-image-dialog'));
        await state('cmtest-q2', 'running');
        return await crow('cmtest-q2').locator('tr').first().innerText();
    },
    repull: async () => { await showImages(); await irow(IMG).locator('.pf-v6-c-table__action button.pf-v6-c-menu-toggle').click(); await f.getByRole('menuitem', { name: 'Download again', exact: true }).click(); await f.locator('.download-in-progress').waitFor({ timeout: 5000 }); await f.locator('.download-in-progress').waitFor({ state: 'detached', timeout: 60000 }); await irow(IMG).locator('.pf-v6-c-table__toggle button').click(); return await irow(IMG).innerText() },
    // The shell of the Console tab: it has the environment of the container, and no more
    // capabilities than the container has (those that Docker keeps, for a program of an OCI image).
    // and the cgroup of the container. What it writes is looked at from the host, in the upper layer.
    env: async () => {
        await expand(C);
        await tab(C, 'Console');
        await crow(C).locator('.container-console').click();
        // a new name each time: what the host changes below a mounted overlay, the container does not see
        const name = `cmtest-env-${Date.now()}`;
        const out = `/var/lib/machines/${C}.mstack/rw/data/${name}`;
        // the shell takes a moment to be there, and typing before that is lost
        for (let i = 0; i < 20 && !(await onHost(f, ['test', '-s', out])).ok; i++) {
            await page.keyboard.type(`{ echo "FOO=[$FOO]"; grep Cap /proc/self/status; [ "$(cat /proc/self/cgroup)" = "$(cat /proc/1/cgroup)" ] && echo same-cgroup; } > /${name}\n`);
            await page.waitForTimeout(1000);
        }
        await hostHas(f, ['grep', '-qx', 'FOO=\\[bar baz\\]', out]);
        await hostHas(f, ['grep', '-q', '^CapBnd:.*00000000a80425fb$', out]);
        await hostHas(f, ['grep', '-qx', 'same-cgroup', out]);
        await shot('env');
        return (await onHost(f, ['cat', out])).out?.replace(/\s+/g, ' ');
    },
    fail: async () => { await showImages(); await irow(IMG).getByRole('button', { name: 'Create container' }).click(); await f.fill('#run-image-dialog-name', 'cmtest-bad'); await f.fill('#run-image-dialog-command', '/nonexistent'); await f.click('#create-image-create-run-btn'); await gone(f.locator('#run-image-dialog')); await crow('cmtest-bad').locator('.ct-badge-container-unhealthy').waitFor({ timeout: 30000 }); return await crow('cmtest-bad').locator('tr').first().innerText() },
    delbad: async () => { await menu('cmtest-bad', 'Delete'); await f.click('#btn-ctr-delete'); await gone(crow('cmtest-bad')) },
    prune: async () => { await f.click('#image-actions-dropdown'); await f.click('#prune-unused-images-button'); await shot('prune'); await f.click('#btn-img-prune'); await f.getByText('0 images total').waitFor({ timeout: 30000 }) },
    imgdelete: async () => { await showImages(); await irow(IMG).locator('.pf-v6-c-table__action button.pf-v6-c-menu-toggle').click(); await f.getByRole('menuitem', { name: 'Delete', exact: true }).click(); await shot('imgdelete'); await f.click('#btn-img-delete'); await gone(irow(IMG)) },
}, 'pull create details stop start restart forcestop delete imgdelete');
