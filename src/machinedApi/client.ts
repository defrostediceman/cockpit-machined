/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* D-Bus plumbing shared by the machined engine. */

import cockpit from 'cockpit';

import type { ConnectionName } from '../types';
import { logDebug } from '../helpers';

/* Default timeout for method calls, in ms */
export const TIMEOUT = 30000;

export type Props = Record<string, cockpit.Variant | undefined>;

/* systemd-machined and the service manager that starts its machines are
 * on the same bus: the system bus for the system instance, and the session
 * bus for the instance of the logged in user.
 */

const clients: Record<string, cockpit.DBusClient> = {};

function client(service: string, connectionName: ConnectionName): cockpit.DBusClient {
    const key = service + ":" + connectionName;
    if (!clients[key]) {
        clients[key] = cockpit.dbus(service, {
            bus: connectionName,
            // The system instance is used with administrative access when
            // the session has it; otherwise polkit decides per call.
            ...(connectionName == "system" ? { superuser: "try" } : {}),
        });
    }
    return clients[key];
}

export const machined = (connectionName: ConnectionName) => client("org.freedesktop.machine1", connectionName);
export const systemd = (connectionName: ConnectionName) => client("org.freedesktop.systemd1", connectionName);
export const networkManager = () => client("org.freedesktop.NetworkManager", "system");

/* Call a D-Bus method.  The signature of the arguments is always passed
 * explicitly, so that the bridge does not need to introspect the service
 * first.
 */
export function call<R extends unknown[] = []>(
    client: cockpit.DBusClient,
    path: string,
    iface: string,
    method: string,
    signature: string = "",
    args: unknown[] = [],
    timeout: number = TIMEOUT,
): Promise<R> {
    logDebug("call", client.options.bus, path, iface + "." + method, JSON.stringify(args));
    return client.call(path, iface, method, args, { type: signature, timeout }) as Promise<R>;
}

const PROPERTIES = "org.freedesktop.DBus.Properties";

export async function getAll(client: cockpit.DBusClient, path: string, iface: string): Promise<Props> {
    const [props] = await call<[Props]>(client, path, PROPERTIES, "GetAll", "s", [iface]);
    return props;
}

export async function get(client: cockpit.DBusClient, path: string, iface: string, name: string): Promise<cockpit.Variant> {
    const [value] = await call<[cockpit.Variant]>(client, path, PROPERTIES, "Get", "ss", [iface, name]);
    return value;
}

/* Variant accessors.  They are deliberately forgiving: properties come and
 * go between systemd versions, and a missing one should cost a field in the
 * UI and not the whole listing.
 */

export function str(props: Props, name: string): string {
    const v = props[name]?.v;
    return typeof v == "string" ? v : "";
}

export function num(props: Props, name: string): number {
    const v = props[name]?.v;
    return typeof v == "number" ? v : 0;
}

/* Many uint64 properties use UINT64_MAX for "not known".  JSON numbers are
 * doubles, so compare against a bound instead of the exact value.
 */
export function known(value: unknown): number | null {
    return typeof value == "number" && value < 2 ** 63 ? value : null;
}
