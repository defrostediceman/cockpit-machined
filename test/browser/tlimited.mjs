// The pages as somebody sees them who has no administrative access (CMTEST_USER=viewer): each says
// so, offers nothing that needs it, and changes nothing.  What is on the host is checked by just vm-check.
// Steps (CMTEST_STEPS): vms containers network firewall extensions units storage
import { start, steps } from './lib.mjs';
const t = await start('machined', { readOnly: true, superuser: false });
const { page, shot } = t;

// another page of the same session, without logging in again
async function open(path) {
    await page.goto(process.env.CMTEST_URL + '/' + path);
    const el = await page.waitForSelector(`iframe[name="cockpit1:localhost/${path}"]`, { timeout: 20000 });
    const f = await el.contentFrame();
    await f.locator('#app > *').first().waitFor({ timeout: 20000 });
    return f;
}

const limited = async () => {
    const text = (await page.locator('#super-user-indicator button').first().innerText()).trim();
    if (!/Limited/.test(text))
        throw new Error('the session is not limited: ' + text);
};

const disabled = async (f, selector) => {
    await f.locator(selector).waitFor({ timeout: 20000 });
    if (!await f.locator(selector).isDisabled())
        throw new Error(selector + ' can be used without administrative access');
};

await steps(t, 'limited', {
    vms: async () => {
        await limited();
        const f = await open('machined');
        // virtual machines of the user's own are allowed, those of the system not
        await f.getByText('Administrative access is needed to manage system VMs').waitFor({ timeout: 20000 });
        await f.locator('#virtual-machines-listing').waitFor({ timeout: 20000 });
        await shot('limited-vms');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
    containers: async () => {
        const f = await open('machined/containers');
        await f.getByText('Administrative access is needed to see system images and stopped containers')
                .waitFor({ timeout: 20000 });
        // not that there are none
        await f.getByText('System images are not shown').waitFor({ timeout: 5000 });
        await shot('limited-containers');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
    network: async () => {
        const f = await open('machined/network');
        await f.locator('#network-limited').waitFor({ timeout: 20000 });
        for (const id of ['#network-add-file', '#network-add-vlan', '#network-add-bond', '#network-add-bridge'])
            await disabled(f, id);
        await shot('limited-network');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
    firewall: async () => {
        const f = await open('nftables');
        await f.locator('#firewall-main').getByText('Administrative access is needed to see the firewall').waitFor({ timeout: 20000 });
        await disabled(f, '#firewall-add-rule');
        await shot('limited-firewall');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
    // everybody may see what is merged
    extensions: async () => {
        const f = await open('extensions');
        await f.locator('#extensions-limited').waitFor({ timeout: 20000 });
        await shot('limited-extensions');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
    units: async () => {
        const f = await open('machined/units');
        await f.locator('#units-list').waitFor({ timeout: 20000 });
        await shot('limited-units');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
    // the same as with it, but for the health: what is on a disk comes from udev
    storage: async () => {
        const f = await open('storage');
        await f.locator('#storage-limited').waitFor({ timeout: 20000 });
        const row = f.locator('#storage-list tr', { hasText: '/sysroot' }).first();
        await row.locator('[data-label="File system"]', { hasText: /\w/ }).waitFor({ timeout: 20000 });
        await row.locator('[data-label="Used"]', { hasText: /\d+%/ }).waitFor({ timeout: 5000 });
        await shot('limited-storage');
        return (await f.locator('#app').innerText()).slice(0, 400);
    },
}, 'vms containers network firewall extensions units storage');
