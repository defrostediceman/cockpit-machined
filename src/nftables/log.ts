/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The packets that rules log, while the page is open */

import cockpit from 'cockpit';

import { errorMessage } from '../shared/util';

const _ = cockpit.gettext;

/* programs/cockpit-nftables-log.  It is in the second place when it was installed from source. */
const RUN = 'PATH=/usr/libexec:/usr/local/libexec:$PATH; exec "$@"';

/* A packet, a second with more than are listed, or a group that another program reads */
export type Logged =
    | { time: number, group: number, prefix: string, links: string[], from?: string, to?: string, what: string }
    | { time: number, missed: true }
    | { busy: number };

/* Ends when it is closed, and with the page: Cockpit stops what a page started */
export const readLog = (groups: string[], onLogged: (logged: Logged[]) => void) =>
    cockpit.spawn(["sh", "-c", RUN, "sh", "cockpit-nftables-log", ...groups], { err: "message", superuser: "require" })
            .stream(data => {
                // what comes after the last whole line is kept for the next time
                const end = data.lastIndexOf("\n") + 1;
                onLogged(data.slice(0, end).split("\n")
                        .filter(Boolean)
                        .flatMap(line => JSON.parse(line)));
                return end;
            });

/* Why it ended.  A shell that does not find a program ends with 127: only the page was installed. */
export const readLogError = (ex: unknown): string =>
    (ex as cockpit.ProcessError).exit_status === 127
        ? _("The program cockpit-nftables-log, which the package cockpit-nftables installs, is not on this host.")
        : errorMessage(ex);
