// The addresses of guests, looking only.  Needs a virtual machine cmtest-vm and a container cmtest-ct that run.
import { start, steps } from './lib.mjs';
const t = await start('machined', { readOnly: true });
const { f, shot } = t;
const look = n => async () => {
    const K = `#machine-${n}-system`;
    await f.click(K + '-name');
    await f.locator(K + '-addresses').waitFor({ timeout: 20000 });
    await f.locator(K + '-networks').scrollIntoViewIfNeeded();
    await shot(`net-${n}`);
    const text = await f.locator(K + '-networks').innerText();
    await f.click('.machines-listing-breadcrumb a');
    return text;
};
await steps(t, 't12', { vm: look('cmtest-vm'), ct: look('cmtest-ct') });
