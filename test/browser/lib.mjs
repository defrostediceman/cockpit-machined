// What the scripts here share: a browser that is logged in to Cockpit, and the loop over the steps of a script.
//
// CMTEST_URL        the Cockpit of the test host of test/vm; just pw-vm sets it.  Without it, the page is the
//                   local session that just pw-local starts on the machine it is run on.
// CMTEST_USER       whom to log in as on the test host (root), and
// CMTEST_PASSWORD   the password for that (cmtest); someone who is not root asks for administrative access
// CMTEST_STEPS      the steps to run, in this order, instead of the ones that the script runs by itself
// CMTEST_LIVE_HOST  "change-this-host" lets a script that changes the host run without CMTEST_URL
import { chromium } from 'playwright-core';

const remote = process.env.CMTEST_URL;
const user = process.env.CMTEST_USER || 'root';
const password = process.env.CMTEST_PASSWORD || 'cmtest';
const PHONE = { width: 390, height: 844 };

// Open a page of Cockpit.  Only a script that says that it is readOnly runs against anything but the
// test host: all others change firewall, network, containers or virtual machines.
export async function start(path = 'machined', { readOnly = false, superuser = true, phone = false } = {}) {
    if (!readOnly && !remote && process.env.CMTEST_LIVE_HOST != 'change-this-host') {
        console.log('refusing to run: this script changes the host, and only the test host of test/vm is there for that (just pw-vm)');
        process.exit(2);
    }
    const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
    const page = await browser.newPage({ viewport: { width: 1300, height: 900 }, hasTouch: phone, ignoreHTTPSErrors: true });
    // errors of the page fail the step that they happen in
    const errors = [];
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) console.log('CONSOLE', m.type(), m.text().slice(0, 300)); });
    page.on('pageerror', e => { console.log('PAGEERROR', e.message); errors.push(e.message); process.exitCode = 1 });
    page.on('crash', () => { console.log('PAGEERROR the page crashed'); errors.push('the page crashed'); process.exitCode = 1 });
    // a --local-session ends when its page goes away, so load the target once and never navigate
    const limited = !remote || user != 'root';
    await page.goto((remote || 'http://localhost:9999') + '/' + path);
    if (remote) {
        await page.fill('#login-user-input', user);
        await page.fill('#login-password-input', password);
        await page.click('#login-button');
    }
    // root has all access and no indicator for it
    if (limited) {
        const ind = page.locator('#super-user-indicator button').first();
        await ind.waitFor({ timeout: 20000 });
        console.log('superuser:', (await ind.innerText()).trim());
        if (superuser && /Limited/.test(await ind.innerText())) {
            await ind.click();
            // the dialog asks for the password, or it only says that there is access now
            const dialog = page.locator('.pf-v6-c-modal-box');
            const prompt = dialog.locator('input[type=password]');
            // without a password to ask for, as with sudo NOPASSWD, the dialog has two: the x and the one below
            const close = dialog.getByRole('button', { name: 'Close' }).last();
            await prompt.or(close).first().waitFor({ timeout: 20000 });
            if (await prompt.count()) {
                await prompt.fill(password);
                await dialog.locator('button.pf-m-primary').click();
            } else {
                await close.click();
            }
            await dialog.waitFor({ state: 'detached', timeout: 20000 });
            await page.locator('#super-user-indicator button', { hasText: 'Administrative' }).waitFor({ timeout: 20000 });
            console.log('superuser now:', (await ind.innerText()).trim());
        }
    }
    // only now: on a small screen the button for the access is in a menu
    if (phone)
        await page.setViewportSize(PHONE);
    const el = await page.waitForSelector(`iframe[name="cockpit1:localhost/${path}"]`, { timeout: 20000 });
    const f = await el.contentFrame();
    await f.locator('#app > *').first().waitFor({ timeout: 20000 });
    // Pictures also show the page on a phone, where nothing may be wider than the screen; a terminal,
    // a display and what scrolls by itself take a moment to follow
    const shot = async name => {
        await page.screenshot({ path: `/w/${name}.png`, fullPage: true });
        if (phone)
            return;
        const size = page.viewportSize();
        await page.setViewportSize(PHONE);
        await page.waitForTimeout(500);
        // the script may have gone to another page since the start
        const shown = page.locator('iframe[name^="cockpit1:"]:visible').contentFrame().locator('body');
        const wide = await shown.evaluate(() => [...document.querySelectorAll('body *')]
                .filter(e => e.getBoundingClientRect().right > document.documentElement.clientWidth + 1 &&
                    !e.closest('.console-ct, .vm-console-vnc, .pf-v6-c-tabs__list') && getComputedStyle(e).visibility != 'hidden')
                .map(e => `${e.tagName} ${e.id} ${e.className}`)[0]);
        await page.screenshot({ path: `/w/${name}-phone.png` });
        await page.setViewportSize(size);
        if (wide)
            throw new Error(`${name}: wider than the screen of a phone: ${wide}`);
    };
    return { browser, page, f, errors, shot };
}

// Run steps of a script, in the order of CMTEST_STEPS or else of `order`, and close the browser.  The
// first step that fails ends the run, and so does an error of the page; the exit status is 1 then.
// A step may close the browser itself, which also ends the run.
export async function steps(t, prefix, actions, order = Object.keys(actions).join(' ')) {
    const { browser, f, errors, shot } = t;
    const names = (process.env.CMTEST_STEPS || order).trim().split(/\s+/);
    const unknown = names.filter(n => !Object.hasOwn(actions, n));
    if (unknown.length > 0) {
        console.log('FAIL no step called', unknown.join(', ') + '; there are:', Object.keys(actions).join(' '));
        process.exitCode = 1;
    }
    for (const name of unknown.length > 0 ? [] : names) {
        const began = Date.now();
        try {
            const result = await actions[name]();
            if (errors.length > 0)
                throw new Error('error on the page: ' + errors[0]);
            console.log('OK  ', name, ((Date.now() - began) / 1000).toFixed(1) + 's', String(result ?? '').replace(/\s+/g, ' '));
        } catch (e) {
            console.log('FAIL', name, String(e.message).split('\n')[0]);
            process.exitCode = 1;
            if (browser.isConnected())
                await shot(`${prefix}-fail-${name}`).catch(() => {});
            break;
        }
        if (!browser.isConnected())
            break;
    }
    if (browser.isConnected()) {
        console.log('alerts', await f.locator('.pf-v6-c-alert').allInnerTexts().catch(() => []));
        await browser.close();
    }
}

// Run a command on the host through the page, with what the page is allowed to do there: for a
// step that has to know what the host has got, when the page does not show it.
export const onHost = (f, argv) => f.evaluate(async argv => {
    try {
        // eslint-disable-next-line no-undef
        return { ok: true, out: await cockpit.spawn(argv, { superuser: 'try', err: 'message' }) };
    } catch (ex) {
        return { ok: false, out: String(ex.message ?? ex) };
    }
}, argv);

// Wait for a command on the host to succeed
export async function hostHas(f, argv, timeout = 20000) {
    const until = Date.now() + timeout;
    while (!(await onHost(f, argv)).ok) {
        if (Date.now() > until)
            throw new Error('the host never got there: ' + argv.join(' '));
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

/* Run the command that the page shows in "where", as somebody would in a terminal */
export const runShown = async (f, where) => {
    const command = (await where.locator('.pf-v6-c-clipboard-copy__text').innerText()).trim();
    const { ok, out } = await onHost(f, ['sh', '-c', command]);
    if (!ok)
        throw new Error(`${command}: ${out}`);
    return command;
};
