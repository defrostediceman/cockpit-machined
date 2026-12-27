/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The few helpers that every page here needs */

export function logDebug(...args: unknown[]): void {
    if (window.debugging === 'all' || window.debugging?.includes('machined'))
        console.debug('machined:', ...args);
}

export function errorMessage(ex: unknown): string {
    if (ex && typeof ex == "object" && "message" in ex && typeof ex.message == "string" && ex.message)
        return ex.message;
    return String(ex);
}

/* systemd uses an earlier download again without verifying it when the server
 * says that it is the same.  It finds those by the address, so how to verify
 * the image becomes a part of that, which the server does not get to see.
 */
export const addressToVerify = (url: string, verify: string): string => verify == "no" ? url : `${url}#${verify}`;

/* A word for a shell, in quotes where it needs them */
export const quoteForShell = (word: string): string => /^[\w@%+=:,./-]+$/.test(word) ? word : "'" + word.replace(/'/g, "'\\''") + "'";

/* Commands that start with sudo, for a host that has only run0 */
export const withRun0 = (command: string): string => command.replace(/(^|&& )sudo /g, "$1run0 ");
