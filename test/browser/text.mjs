// The page for system extensions: the cmtest-* extensions that just vm-check puts on the host.
// Steps (CMTEST_STEPS): look off on boot run0 merge remove check update add blocked, and with a configuration extension,
// by themselves, conffiles confback confdir
// What the host has after them is checked from the host, by just vm-check.
import { onHost, runShown, start, steps } from './lib.mjs';
const t = await start('extensions');
const { f } = t;
await f.locator('#extensions-list').waitFor({ timeout: 20000 });
const row = n => f.locator(`tbody:has(tr[data-row-name="${n}"])`);
const state = async (n, text) => { await row(n).locator('.pf-v6-c-label', { hasText: text }).waitFor({ timeout: 20000 }); return n + ': ' + text };
const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
const shot = name => t.shot('ext-' + name);
const commands = async n => {
    if (await row(n).getByRole('tab', { name: 'Commands' }).count() == 0)
        await row(n).locator('.pf-v6-c-table__toggle button').first().click();
    await row(n).getByRole('tab', { name: 'Commands' }).click();
    return label => row(n).locator('.extensions-commands .pf-v6-c-description-list__group', { has: f.getByText(label, { exact: true }) });
};
const run = async (n, label) => {
    const command = (await commands(n))(label);
    await shot(label.replaceAll(' ', '-').toLowerCase());
    return await runShown(f, command);
};
const file = path => f.locator(`tr[data-file="/etc/cmtest/${path}"]`);
const openFiles = async () => {
    await row('cmtest-conf').waitFor({ timeout: 20000 });
    if (await f.locator('.extensions-files').count() == 0) {
        await row('cmtest-conf').locator('.pf-v6-c-table__toggle button').first().click();
        await row('cmtest-conf').getByRole('tab', { name: 'Files' }).click();
    }
    await file('kept').waitFor({ timeout: 20000 });
};
const back = async path => {
    await file(path).locator('.extensions-file-restore').click();
    const command = f.locator('#extensions-restore-dialog-command');
    await command.waitFor({ timeout: 20000 });
    await shot('restore');
    const text = await f.locator('#extensions-restore-dialog').innerText();
    await runShown(f, f.locator('#extensions-restore-dialog'));
    await f.locator('#extensions-restore-dialog footer').getByRole('button', { name: 'Close' }).click();
    await gone(f.locator('#extensions-restore-dialog'));
    return text;
};
await steps(t, 'ext', {
    look: async () => {
        await state('cmtest-good', 'Merged');
        await state('cmtest-old', 'Not compatible');
        await row('cmtest-old').locator('.pf-v6-c-table__toggle button').click();
        await f.getByText('It is for fedora 1, but the host is fedora').waitFor({ timeout: 20000 });
        await shot('look');
        return (await f.locator('#extensions-list tbody tr').first().innerText());
    },
    off: async () => { const c = await run('cmtest-good', 'Turn off permanently'); await state('cmtest-good', 'Off'); return c },
    boot: async () => { const c = await run('cmtest-good', 'Turn off until the next reboot'); await state('cmtest-good', 'Off'); return c },
    on: async () => { const c = await run('cmtest-good', 'Turn on'); await state('cmtest-good', 'Merged'); return c },
    // on a host without sudo, which is how this page got to be root already
    run0: async () => {
        await onHost(f, ['mount', '--bind', '/dev/null', '/usr/bin/sudo']);
        try {
            await f.evaluate(() => { setTimeout(() => window.location.reload(), 100) });
            await t.page.waitForTimeout(3000);
            const commands = [await run('cmtest-good', 'Turn off permanently')];
            await state('cmtest-good', 'Off');
            commands.push(await run('cmtest-good', 'Turn on'));
            await state('cmtest-good', 'Merged');
            if (!commands.every(c => /^run0 .* && run0 /.test(c)))
                throw new Error('not with run0: ' + commands.join(' and '));
            return commands.join(' and ');
        } finally {
            await onHost(f, ['umount', '/usr/bin/sudo']);
        }
    },
    // the same mount as the transient /etc of bootc, which leaves no room for another overlay
    blocked: async () => {
        await f.locator('#extensions-blocked-confext', { hasText: '/etc is transient' }).waitFor({ timeout: 20000 });
        await state('cmtest-full', 'Not merged');
        if (await f.locator('#extensions-pending, #extensions-blocked-sysext').count())
            throw new Error('the page offers to merge it, or says the same of /usr');
        await shot('blocked');
    },
    // one that was put there behind the back of the page
    merge: async () => {
        await f.locator('#extensions-pending', { hasText: 'cmtest-late' }).waitFor({ timeout: 20000 });
        await shot('pending');
        await f.click('#extensions-merge');
        await gone(f.locator('#extensions-pending'));
        await f.locator('#extensions-done', { hasText: 'The extensions were merged' }).waitFor({ timeout: 20000 });
        return await state('cmtest-late', 'Merged');
    },
    remove: async () => {
        const command = await run('cmtest-late', 'Delete');
        await gone(row('cmtest-late'));
        // an update would bring this one back
        if (await (await commands('cmtest-up'))('Delete').count())
            throw new Error('a command to remove what a component keeps');
        return command;
    },
    check: async () => {
        await f.click('#extensions-check');
        await f.locator('#extensions-sysext-cmtest-up-update', { hasText: 'Update to 2' }).waitFor({ timeout: 30000 });
        await shot('check');
    },
    update: async () => {
        await f.click('#extensions-check');
        await f.click('#extensions-sysext-cmtest-up-update');
        await row('cmtest-up').locator('td[data-label="Version"]', { hasText: '2' }).waitFor({ timeout: 30000 });
        await gone(f.locator('#extensions-sysext-cmtest-up-update'));
        await row('cmtest-up').getByText('Up to date').waitFor({ timeout: 20000 });
        await f.locator('#extensions-done', { hasText: 'was updated' }).waitFor({ timeout: 5000 });
        return await state('cmtest-up', 'Merged');
    },
    // as the page says, with an address and a name put in; the test server has no signature
    add: async () => {
        const shown = (await f.locator('#extensions-add .pf-v6-c-clipboard-copy__text').innerText()).trim();
        const command = shown.replace('URL NAME', 'http://127.0.0.1:8099/cmtest-web-1.0.raw cmtest-web');
        const refused = await onHost(f, ['sh', '-c', command]);
        if (refused.ok)
            throw new Error('an image without a signature was taken');
        if (!(await onHost(f, ['sh', '-c', command.replace('--verify=signature', '--verify=checksum')])).ok)
            throw new Error('an image with a checksum was not taken');
        await state('cmtest-web', 'Merged');
        return refused.out;
    },
    // which files of a configuration extension are in use
    conffiles: async () => {
        await openFiles();
        await row('cmtest-conf').locator('.extensions-hidden', { hasText: '5 files' }).waitFor({ timeout: 20000 });
        if (await f.locator('#extensions-pending').count())
            throw new Error('what was merged a moment ago is said not to be');
        await shot('files');
        const states = {};
        for (const path of ['kept', 'changed', 'deleted', 'gone/one', 'gone/two', 'again/one'])
            states[path] = await file(path).getAttribute('data-state') + (await file(path).locator('.extensions-file-restore').count() ? '+' : '');
        const expected = '{"kept":"used","changed":"changed+","deleted":"deleted+","gone/one":"deleted+","gone/two":"deleted+","again/one":"replaced"}';
        if (JSON.stringify(states) != expected)
            throw new Error('not the states of the files: ' + JSON.stringify(states));
        return '5 files changed';
    },
    confback: async () => {
        await openFiles();
        const text = await back('changed');
        if (!text.includes('-shipped changed') || !text.includes('+local changed'))
            throw new Error('the dialog does not say what is lost: ' + text);
        await f.locator('tr[data-file="/etc/cmtest/changed"][data-state="used"]').waitFor({ timeout: 30000 });
        return 'back';
    },
    confdir: async () => {
        await openFiles();
        const text = await back('gone/one');
        if (!text.includes('/etc/cmtest/gone/two'))
            throw new Error('the dialog does not name all that comes back: ' + text);
        await f.locator('tr[data-file="/etc/cmtest/gone/two"][data-state="used"]').waitFor({ timeout: 30000 });
        return 'both files are back';
    },
}, 'look off on boot on merge remove check update add');
