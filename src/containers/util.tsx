/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React from 'react';
import cockpit from 'cockpit';

import { SortByDirection } from '@patternfly/react-table';
import type { ListingTableRowProps } from "cockpit-components-table.jsx";

import type { Machine } from '../types';
import { appState } from '../state';

const _ = cockpit.gettext;

/* The machined of the system also has the machines that users registered with it */
export const Owner = ({ machine }: { machine: Machine }) => {
    const uid = machine.running?.uid;
    if (machine.connectionName == "system" && !uid)
        return <>{_("system")}</>;
    const own = machine.connectionName != "system" || uid === appState.loggedUser?.id;
    return <div><span className="ct-grey-text">{_("user:")} </span>{own ? appState.loggedUser?.name : uid}</div>;
};

/* Sort the rows of a table by the sort keys of a column */
export function sortRows(
    rows: ListingTableRowProps[],
    direction: SortByDirection,
    idx: number,
    numeric: number[]
): ListingTableRowProps[] {
    const key = (row: ListingTableRowProps): string => {
        const column = row.columns[idx];
        return column && typeof column == "object" && "sortKey" in column ? column.sortKey ?? "" : "";
    };
    const sorted = [...rows].sort((a, b) => numeric.includes(idx)
        ? Number(key(b)) - Number(key(a))
        : key(a).localeCompare(key(b)));
    return direction == SortByDirection.asc ? sorted : sorted.reverse();
}
