/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The order in which virtual machines start at boot, as settings of their units.
 *
 * "After=" only orders units that start at the same time: it starts no other
 * VM, and one that is not there or does not start at boot is not waited for.
 */

export interface StartOrder {
    /* the names of the VMs that start before this one */
    after: string[];
    /* how long those that start after this one wait for its guest, in seconds */
    delay: number;
}

export const NO_ORDER: StartOrder = { after: [], delay: 0 };

/* The boot of the host is only complete after all delays */
export const MAX_DELAY = 600;

export const validDelay = (delay: number): boolean => Number.isInteger(delay) && delay >= 0 && delay <= MAX_DELAY;

/* The unit has started once this ends.  Only what starts machines.target,
 * as the boot does, waits: that has a job until all of its machines have started.
 * A VM that is shut down meanwhile ends it, or it could not be started again.
 */
const DELAY = `ExecStartPost=-sh -c 'test -z "$$(systemctl show -P Job machines.target)" || waitpid -t `;

export const afterSettings = ({ after }: StartOrder): string[] =>
    after.map(name => `After=systemd-vmspawn@${name}.service`);

/* systemd ends a VM whose unit takes longer to start than its timeout, which is two minutes without this */
export const delaySettings = ({ delay }: StartOrder): string[] =>
    delay ? [`TimeoutStartSec=${delay + 120}`, `${DELAY}${delay} $$MAINPID'`] : [];

/* The VMs among these units */
export const vmsOfUnits = (units: string[]): string[] =>
    units.flatMap(unit => /^systemd-vmspawn@(.+)\.service$/.exec(unit)?.[1] ?? []);

/* What the drop-in of a VM has of these */
export function parseOrder(dropin: string | null): StartOrder {
    const values = (setting: string) => (dropin ?? "").split("\n").filter(line => line.startsWith(setting))
            .map(line => line.slice(setting.length));
    return { after: vmsOfUnits(values("After=")), delay: parseInt(values(DELAY)[0] ?? "0") };
}
