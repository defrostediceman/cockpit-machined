/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import { useEffect } from 'react';

/* A dialog can be longer than the screen: when a problem comes up, show the first one */
export function useProblemInView(...problems: unknown[]) {
    useEffect(() => {
        if (problems.some(Boolean)) {
            document.querySelector(".pf-v6-c-modal-box :is(.pf-v6-c-alert.pf-m-danger, .pf-v6-c-alert.pf-m-warning:has(button), .pf-v6-c-helper-text__item.pf-m-error, [aria-invalid=true])")
                    ?.scrollIntoView({ block: "center" });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, problems);
}
