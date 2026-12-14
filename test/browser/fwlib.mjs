// The zone dialog of the firewall page, for the scripts that make several zones
export const D = '#firewall-zone-dialog';
export const row = (f, n) => f.locator(`#firewall-zones tr[data-row-name="${n}"]`);
export const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });

// Add or change a zone; fields that are not given stay as they are.  With `refused`, the change has
// to be turned down with these words, and nothing may come of it.
export async function zone(f, name, z, refused) {
    const before = await row(f, name).count() ? await row(f, name).innerText() : null;
    if (before !== null) await row(f, name).locator('.firewall-zone-edit').click();
    else { await f.click('#firewall-add-zone'); await f.fill(D + '-name', name) }
    if (z.interfaces !== undefined) await f.fill(D + '-interfaces', z.interfaces);
    if (z.incoming !== undefined) await f.selectOption(D + '-incoming', z.incoming);
    if (z.allowed !== undefined) await f.fill(D + '-allowed', z.allowed);
    if (z.forward !== undefined) await f.fill(D + '-forward', z.forward);
    if (z.blocked !== undefined) await f.fill(D + '-blocked', z.blocked);
    if (z.nat !== undefined) await f.setChecked(D + '-masquerade', z.nat);
    await f.click(D + '-keep-transient');
    await f.click(D + '-apply');
    if (refused) {
        const alert = f.locator(D + ' .pf-v6-c-alert', { hasText: refused });
        await alert.waitFor({ timeout: 15000 });
        const text = await alert.innerText();
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone(f.locator(D));
        const after = await row(f, name).count() ? await row(f, name).innerText() : null;
        if (after !== before)
            throw new Error(`zone ${name} changed although the change was refused`);
        return text;
    }
    await gone(f.locator(D));
    // the next dialog needs the zones as they are now, which the row shows
    await row(f, name).waitFor({ timeout: 15000 });
    for (const until = Date.now() + 15000; await row(f, name).innerText() === before;) {
        if (Date.now() > until)
            throw new Error(`zone ${name} looks as before the change`);
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    return await row(f, name).innerText();
}

// Delete the zones of the tests, and no others
export async function clean(f) {
    for (;;) {
        const r = f.locator('#firewall-zones tr[data-row-name^="cmtest"]').first();
        if (!await r.count()) break;
        const name = await r.getAttribute('data-row-name');
        await r.locator('.firewall-zone-remove').click();
        await f.click('#firewall-zone-remove-dialog-apply');
        await gone(f.locator('#firewall-zone-remove-dialog'));
        await gone(row(f, name));
    }
}
