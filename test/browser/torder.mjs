// The start order of the virtual machines cmtest-ord1 and cmtest-ord2, which just vm-check makes.
// It also looks when they start.
// Steps (CMTEST_STEPS): set circle autostart first none second
import { start, steps } from './lib.mjs';
import { id, remove } from './vmlib.mjs';
const t = await start();
const { page, f, shot } = t;
const D = '#vm-start-order-dialog'; const FIRST = 'cmtest-ord1'; const SECOND = 'cmtest-ord2';
const list = () => f.click('.machines-listing-breadcrumb a');
const gone = () => f.locator(D).waitFor({ state: 'detached', timeout: 30000 });
const open = async n => { await f.click(id(n) + '-name'); await f.click(id(n) + '-start-order-edit') };
const save = async (n, text) => {
    await f.click(D + '-apply');
    await gone();
    await f.locator(id(n) + '-start-order', { hasText: text }).waitFor({ timeout: 15000 });
    await shot('order-' + n);
    await list();
};
await steps(t, 'order', {
    set: async () => {
        await open(FIRST);
        await f.fill('#vm-start-order-delay', '601');
        await f.locator(D + '-apply[disabled]').waitFor({ timeout: 5000 });
        await f.fill('#vm-start-order-delay', '20');
        await save(FIRST, 'Delay of 20 seconds');
        await open(SECOND);
        await f.locator('#vm-start-order-after-' + FIRST).check();
        await shot('order-dialog');
        await save(SECOND, 'After ' + FIRST);
    },
    circle: async () => {
        await open(FIRST);
        await f.locator('#vm-start-order-after-' + SECOND).check();
        await f.click(D + '-apply');
        await f.locator(D, { hasText: `${SECOND} already starts after ${FIRST}` }).waitFor({ timeout: 10000 });
        await shot('order-circle');
        await f.locator(D).getByRole('button', { name: 'Cancel' }).click();
        await gone();
        await list();
    },
    autostart: async () => {
        for (const n of [FIRST, SECOND]) {
            await f.click(id(n) + '-name');
            await f.locator(id(n) + '-autostart-switch').click({ force: true });
            await f.locator(id(n) + '-autostart-switch:checked').waitFor({ state: 'attached', timeout: 15000 });
            await list();
        }
    },
    first: () => remove(page, f, FIRST),
    // one that is gone can be taken out
    none: async () => {
        await open(SECOND);
        await f.locator('#vm-start-order-after-' + FIRST).uncheck();
        await save(SECOND, /^None/);
    },
    second: () => remove(page, f, SECOND),
}, 'set circle autostart first none second');
