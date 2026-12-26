// The firewall page, for the scripts that make several changes
export const W = '#firewall-wizard';
export const gone = l => l.waitFor({ state: 'detached', timeout: 60000 });
export const ready = f => f.locator('#firewall-add-rule:not([disabled])').waitFor({ timeout: 20000 });
export const chain = (f, name) => f.locator(`#firewall-chain-${name}`);
export const rows = (f, name) => chain(f, name).locator('tbody tr[data-row-name]');

const lines = async f => (await f.locator('.firewall-line').allInnerTexts()).join('\n');

// Until the rules are not what they were; what they count changes by itself
async function changed(f, before) {
    for (const until = Date.now() + 15000; await lines(f) === before;) {
        if (Date.now() > until)
            throw new Error('the page looks as before the change');
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

// Apply a dialog, or with `refused`, have it turned down with these words and close it
export async function finish(f, dialog, refused) {
    await f.click(dialog + '-apply');
    if (!refused) return await gone(f.locator(dialog));
    const alert = f.locator(dialog + ' .pf-v6-c-alert', { hasText: refused });
    await alert.waitFor({ timeout: 15000 });
    const text = await alert.innerText();
    await f.locator(dialog).getByRole('button', { name: 'Cancel' }).click();
    await gone(f.locator(dialog));
    return text;
}

async function side(f, which, value) {
    const [kind, what] = value;
    await f.selectOption(`${W}-${which}`, kind);
    if (kind == 'set') await f.selectOption(`${W}-${which}-set`, what);
    else if (what) await f.fill(`${W}-${which}-value`, what);
}

// Add a rule with the wizard: from and to are [kind, value]; without services it is about everything
export async function wizard(f, { from = ['any'], to = ['host'], services, action = 'accept', both, comment, keep = 'transient', refused, look }) {
    await ready(f);
    const before = await lines(f);
    await f.click('#firewall-add-rule');
    await side(f, 'from', from);
    await side(f, 'to', to);
    if (both) await f.check(W + '-both');
    if (look) await look('who');
    await f.click(W + '-next');
    if (services) await f.fill(W + '-services', services);
    else await f.check(W + '-everything');
    await f.selectOption(W + '-action', action);
    if (comment) await f.fill(W + '-comment', comment);
    if (look) await look('what');
    await f.click(W + '-next');
    await f.locator(W + '-apply').waitFor({ timeout: 5000 });
    const nft = (await f.locator(W + ' .firewall-nft').allInnerTexts()).join(' / ');
    await f.check(`${W}-keep-${keep}`);
    if (look) await look('review');
    const said = await finish(f, W, refused);
    if (refused) return said;
    await changed(f, before);
    return nft;
}

// Fill in the dialog for a rule, a chain or a set, which is open, and apply it
export async function fill(f, dialog, fields, { keep = 'transient', refused } = {}) {
    for (const [field, value] of Object.entries(fields)) {
        const input = f.locator(`${dialog}-${field}`);
        if (typeof value == 'boolean') await input.setChecked(value);
        else if (await input.evaluate(e => e.tagName) == 'SELECT') await input.selectOption(value);
        else await input.fill(value);
    }
    await f.check(`${dialog}-keep-${keep}`);
    return await finish(f, dialog, refused);
}

export async function addChain(f, fields, options) {
    await ready(f);
    await f.click('#firewall-add-chain');
    await fill(f, '#firewall-chain-dialog', fields, options);
    await chain(f, fields.name || fields.kind).waitFor({ timeout: 15000 });
}

export async function addRule(f, name, fields, options = {}) {
    await ready(f);
    const before = await rows(f, name).count();
    await chain(f, name).locator('.firewall-chain-add-rule').click();
    const said = await fill(f, '#firewall-rule-dialog', fields, options);
    if (options.refused) return said;
    await rows(f, name).nth(before).waitFor({ timeout: 15000 });
    return await rows(f, name).allInnerTexts();
}

export async function addSet(f, fields) {
    await ready(f);
    await f.click('#firewall-add-set');
    await fill(f, '#firewall-set-dialog', fields);
    await f.locator(`#firewall-sets tr[data-row-name="${fields.name}"]`).waitFor({ timeout: 15000 });
}

// Delete every chain and set: the test host has none but those of the tests
export async function clean(f) {
    await ready(f);
    for (const [remove, dialog] of [['.firewall-chain-remove', '#firewall-chain-remove-dialog'], ['.firewall-set-remove', '#firewall-set-remove-dialog']]) {
        for (let left; (left = await f.locator(remove).count()) > 0;) {
            await f.locator(remove + ':not([disabled])').first().click();
            await finish(f, dialog);
            await f.waitForFunction(([s, n]) => document.querySelectorAll(s).length < n, [remove, left], { timeout: 15000 });
        }
    }
    await f.locator('#firewall-empty').waitFor({ timeout: 15000 });
}
