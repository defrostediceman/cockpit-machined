/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { useState } from 'react';

import { useDialogs } from 'dialogs.jsx';

import { errorMessage } from './util';

/* Run what a dialog is for: it closes when that worked, and says why not otherwise */
export function useAction(onDone: () => void) {
    const Dialogs = useDialogs();
    const [error, setError] = useState<string | null>(null);
    const [inProgress, setInProgress] = useState(false);

    async function run(action: () => Promise<void>) {
        setError(null);
        setInProgress(true);
        try {
            await action();
            Dialogs.close();
        } catch (ex) {
            setError(errorMessage(ex));
            setInProgress(false);
        }
        onDone();
    }

    return { error, inProgress, run, close: () => { if (!inProgress) Dialogs.close(); } };
}
