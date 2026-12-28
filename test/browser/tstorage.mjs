// The disks of the test host, compared with what lsblk says there.  just vm-check attaches two images: one is
// mounted, and nothing uses the other.  Its smartctl says that vda fails.
// Steps (CMTEST_STEPS): look health follow overview
import { hostHas, onHost, start, steps } from './lib.mjs';
const DIR = '/var/tmp/cmtest-storage';
const t = await start('storage');
const { f } = t;
const row = id => f.locator(`#storage-list tr[data-row-id="${id}"]`);
const shot = name => t.shot('storage-' + name);
const host = async (...argv) => {
    const { ok, out } = await onHost(f, argv);
    if (!ok)
        throw new Error(argv[0] + ': ' + out);
    return out;
};
const loopOf = async file => (await host('losetup', '--noheadings', '--output', 'NAME', '--associated', `${DIR}/${file}`)).trim().replace('/dev/', '');
const is = async (id, label, wanted) => {
    const found = (await row(id).locator(`[data-label="${label}"]`)
            .innerText()).replace(/\s+/g, ' ').trim();
    if (found != wanted)
        throw new Error(`${label} of ${id} is "${found}" and not "${wanted}"`);
};
// what is below a device has the names from the disk down to it as its id
async function compare(device, above = []) {
    const path = [...above, device.name];
    const id = path.join(' ');
    // eslint-disable-next-line no-undef
    const size = await f.evaluate(n => cockpit.format_bytes(n, { base2: true }), device.size);
    await is(id, 'Size', size.replace(/\s+/g, ' '));
    await is(id, 'File system', [device.fstype, device.label].filter(Boolean).join(' '));
    const places = row(id).locator('[data-label="Mounted at"]');
    const more = places.getByRole('button', { name: /\d+ more/ });
    if (await more.count())
        await more.click();
    for (const place of device.mountpoints.filter(Boolean))
        await places.getByText(place, { exact: true }).waitFor({ timeout: 5000 });
    let count = 1;
    for (const child of device.children ?? [])
        count += await compare(child, path);
    return count;
}
await f.locator('#storage-list tbody tr').first()
        .waitFor({ timeout: 20000 });
await steps(t, 'storage', {
    look: async () => {
        const { blockdevices } = JSON.parse(await host('lsblk', '--json', '--bytes', '--output', 'NAME,TYPE,SIZE,FSTYPE,LABEL,MOUNTPOINTS'));
        let count = 0;
        for (const device of blockdevices.filter(d => d.type != 'loop'))
            count += await compare(device);
        const mounted = await loopOf('mounted.raw');
        await is(mounted, 'Type', 'Loop device');
        await is(mounted, 'File system', 'ext4 cmtest-fs');
        await is(mounted, 'Mounted at', DIR + '/at');
        const used = (await host('lsblk', '--noheadings', '--output', 'FSUSE%', '/dev/' + mounted)).trim();
        await row(mounted).locator('[data-label="Used"]', { hasText: used }).waitFor({ timeout: 5000 });
        const idle = await loopOf('idle.raw');
        if (!idle || await row(idle).count())
            throw new Error(`the image that nothing uses is shown, or not attached: "${idle}"`);
        // the disk of the test host is a virtual one, of which nobody knows whether it rotates
        await is('vda', 'Type', 'Disk');
        await shot('look');
        return count + ' devices';
    },
    health: async () => {
        await row('vda').getByText('Failing', { exact: true })
                .waitFor({ timeout: 15000 });
        await f.locator('#storage-failing', { hasText: '1 disk is failing' }).getByText('sudo smartctl -a /dev/vda', { exact: true })
                .waitFor({ timeout: 5000 });
        await shot('health');
    },
    follow: async () => {
        const mounted = await loopOf('mounted.raw');
        await row(mounted).waitFor({ timeout: 5000 });
        await hostHas(f, ['umount', DIR + '/at']);
        await row(mounted).waitFor({ state: 'detached', timeout: 20000 });
    },
    // which says so before anybody has opened the page
    overview: async () => {
        await t.page.goto(process.env.CMTEST_URL + '/system');
        await t.page.frameLocator('iframe[name="cockpit1:localhost/system"]').getByText('1 disk is failing')
                .click({ timeout: 30000 });
        await t.page.frameLocator('iframe[name="cockpit1:localhost/storage"]').locator('#storage-failing')
                .waitFor({ timeout: 10000 });
        await t.page.screenshot({ path: '/w/storage-overview.png', fullPage: true });
    },
}, 'look health follow overview');
