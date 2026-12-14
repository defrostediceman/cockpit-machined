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
