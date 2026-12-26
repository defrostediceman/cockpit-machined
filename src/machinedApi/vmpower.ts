/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Shutting a virtual machine down with its power button, and what comes after
 * that: starting it again, or keeping "Restart=" of its unit from doing so.
 *
 * This takes minutes with some guests, and has to be finished when the page is
 * closed in the meantime.  So a transient unit on the host does it, and the
 * page only waits for that.  There is one such unit for each VM: a later
 * request takes the place of an earlier one, and forcing the VM off cancels it.
 */

import cockpit from 'cockpit';

import type { ConnectionName } from '../types';
import { logDebug } from '../helpers';

/* A guest only hears the power button once it has booted far enough, and a
 * press before is lost.  So it is pressed again after each of these delays, in
 * seconds; the last one is then used until the time is up.
 */
const DELAYS = [10, 10, 10, 15, 15, 20, 30];
const TIME_LIMIT = 300;

/* Starting a VM again after a crash.  systemd-vmspawn exits with 1 when QEMU was
 * killed or has crashed, and with 0 after a shutdown.  Forcing a VM off kills
 * QEMU as well, and stops the unit within the delay.
 *
 * After a crash systemd-vmspawn leaves the machine registered.  Machined keeps
 * it for as long as the unit waits to be started again, and the start fails
 * because there is a machine of that name.  And systemd-vmspawn waits without a
 * limit for its swtpm to end, which the watchdog cuts short.
 */
export const RESTART = [
    "Restart=on-failure",
    "RestartSec=10",
    "WatchdogSec=30",
    "WatchdogSignal=SIGKILL",
    `ExecStopPost=-sh -c 'test "$$SERVICE_RESULT" = success || ` +
        "busctl -q call org.freedesktop.machine1 /org/freedesktop/machine1 org.freedesktop.machine1.Manager UnregisterMachine s %i'",
];
/* without this systemd would try forever: five starts, its limit, take longer than 10 seconds */
export const RESTART_LIMIT = "StartLimitIntervalSec=10min";

export const parseRestart = (dropin: string | null): boolean => (dropin ?? "").split("\n").includes(RESTART[0]);

/* What the script exits with; systemctl does not use these */
export const NO_REACTION = 93;
export const STILL_ACTIVE = 94;
export const GONE = 95;

/* The leader of the machine is QEMU: when that has ended, nothing can be lost
 * any more.  Its start time tells it from a later process with that number.
 * The unit is only touched after that.  It gets time to clean up; a query that
 * fails, such as while systemd is re-executed, does not mean that it has ended.
 */
export const SCRIPT = `
then=$1 leader=$2 control=$3 unit=$4 manager=$5 limit=$6
shift 6
trap '' PIPE

lives() {
    { read -r stat < "/proc/$leader/stat"; } 2>/dev/null || return 1
    set -- \${stat##*) }
    [ "$1" != Z ] && [ "$1" != X ] && began=\${20}
}
clock() { read -r up rest < /proc/uptime; now=\${up%%.*}; }
run() { systemctl "$manager" show -p MainPID -p InvocationID -- "$unit"; }

lives || exit ${GONE}
born=$began
if [ -n "$unit" ]; then before=$(run) || exit 1; fi
varlinkctl --json=short call "$control" io.systemd.MachineInstance.PowerOff '{}' >/dev/null || exit 1
clock
end=$((now + limit)) next=$((now + $1))

while lives && [ "$began" = "$born" ]; do
    clock
    [ "$now" -lt "$end" ] || exit ${NO_REACTION}
    if [ "$now" -ge "$next" ]; then
        varlinkctl --json=short call "$control" io.systemd.MachineInstance.PowerOff '{}' >/dev/null 2>&1
        [ $# -le 1 ] || shift
        next=$((now + $1))
    fi
    sleep 0.1
done
[ -n "$unit" ] || exit 0

clock
if [ "$then" = reboot ]; then end=$((now + 90)); else end=$((now + 10)); fi
until after=$(run 2>/dev/null) && [ "$after" != "$before" ]; do
    clock
    if [ "$now" -ge "$end" ]; then
        [ "$then" != reboot ] || exit ${STILL_ACTIVE}
        break
    fi
    sleep 0.1
done

if [ "$then" = reboot ]; then
    systemctl "$manager" reset-failed -- "$unit" 2>/dev/null
    systemctl "$manager" start --job-mode=fail -- "$unit"
else
    systemctl "$manager" stop -- "$unit"
    result=$?
    systemctl "$manager" reset-failed -- "$unit" 2>/dev/null
    exit $result
fi
`;

const manager = (connectionName: ConnectionName) => connectionName == "system" ? "--system" : "--user";
const powerUnit = (name: string) => `cockpit-machined-power-${name}.service`;

/* Do not go on with an earlier request, if there is one */
export async function cancelVmPower(connectionName: ConnectionName, name: string): Promise<void> {
    await cockpit.spawn(["systemctl", manager(connectionName), "stop", powerUnit(name)],
                        { err: "ignore", ...(connectionName == "system" ? { superuser: "try" } : {}) })
            .catch(ex => logDebug("no earlier request for", name, ex));
}

/* Returns when that is done or was cancelled.  "unit" is empty for a VM that
 * no unit starts.
 */
export async function runVmPower(
    then: "off" | "reboot", connectionName: ConnectionName, name: string, leader: number, control: string, unit: string
): Promise<void> {
    await cancelVmPower(connectionName, name);
    await cockpit.spawn(["systemd-run", manager(connectionName), "--quiet", "--collect", "--wait", "--pipe",
        "--service-type=exec", "--expand-environment=no", "--unit=" + powerUnit(name),
        "--description=Power request for the virtual machine " + name, "--",
        "/bin/sh", "-c", SCRIPT, "sh", then, String(leader), control, unit, manager(connectionName),
        String(TIME_LIMIT), ...DELAYS.map(String)],
                        { err: "message", ...(connectionName == "system" ? { superuser: "try" } : {}) });
}
