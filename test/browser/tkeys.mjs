// The keys above the consoles, on the touch screen of a phone.  Steps (CMTEST_STEPS): container, for
// cmtest-c1, or vm, for cmtest-fu, where anna logs in on the graphical console and writes a file.
import { hostHas, start, steps } from './lib.mjs';
const vm = process.env.CMTEST_STEPS == 'vm';
const t = await start(vm ? 'machined' : 'machined/containers', { phone: true });
const { page, f, shot } = t;
const oneRow = async () => {
    const rows = await f.locator('.console-keys button').evaluateAll(keys => new Set(keys.map(key => key.offsetTop)).size);
    if (rows != 1)
        throw new Error(`the keys take ${rows} rows`);
};
const tap = key => f.locator(`.console-keys [data-key="${key}"]`).tap();
// how the keyboard of many a phone types: the page has no word before it is finished
const compose = async text => {
    const cdp = await page.context().newCDPSession(page);
    for (let n = 1; n <= text.length; n++)
        await cdp.send('Input.imeSetComposition', { text: text.slice(0, n), selectionStart: n, selectionEnd: n });
    await page.waitForTimeout(500);
};
const type = async text => { await page.keyboard.type(text, { delay: 80 }); await page.waitForTimeout(500) };
await steps(t, 'keys', {
    container: async () => {
        const row = f.locator('#containers-containers tbody:has(tr[data-row-name="cmtest-c1"])');
        await row.locator('.pf-v6-c-table__action button').tap();
        await f.getByRole('menuitem', { name: 'Open console', exact: true }).tap();
        await f.locator('#container-console-dialog .xterm').tap();
        await page.waitForTimeout(3000);
        const out = '/var/lib/machines/cmtest-c1.mstack/rw/data/cmtest-keys';
        await type('cat > /cmtest-keys\n');
        await tap('Control');
        await type('d');
        // Ctrl for one character: the second "c" is only that
        await type('sleep 1000\n');
        await tap('Control');
        await compose('c');
        await type('echo ab\n');
        await tap('ArrowUp');
        await type('c > /');
        await compose('cmtest-key');
        await tap('Tab');
        await oneRow();
        await shot('keys-container');
        await type('\n');
        await hostHas(f, ['grep', '-qx', 'abc', out]);
    },
    vm: async () => {
        await f.locator('#machine-cmtest-fu-system-name').tap();
        await f.locator('.vm-console-vnc canvas').first().waitFor({ timeout: 20000 });
        await page.waitForTimeout(3000);
        await tap('keyboard');
        await type('\n');
        await page.waitForTimeout(3000);
        await type('anna\n');
        await page.waitForTimeout(3000);
        await type('cmtest-pw\n');
        await page.waitForTimeout(5000);
        await type('sleep 1000\n');
        await tap('Control');
        await type('c');
        await type('echo Kez');
        await page.keyboard.press('Backspace');
        await type('y_c > ~/Keys\n');
        await oneRow();
        await shot('keys-vm');
    },
}, 'container');
