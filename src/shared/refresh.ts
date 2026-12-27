/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { useEffect } from 'react';
import cockpit from 'cockpit';

/* Refresh a page at first, from time to time, and when somebody comes back
 * to it, such as from the terminal where a command that it shows was run
 */
export function useRefresh(refresh: () => unknown, interval: number): void {
    useEffect(() => {
        const look = () => { if (!cockpit.hidden) refresh(); };
        refresh();
        const timer = window.setInterval(look, interval);
        cockpit.addEventListener("visibilitychange", look);
        return () => {
            window.clearInterval(timer);
            cockpit.removeEventListener("visibilitychange", look);
        };
    }, [refresh, interval]);
}
