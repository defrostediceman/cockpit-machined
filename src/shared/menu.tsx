/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* KebabDropdown of Cockpit's library, whose button has no name for screen readers */

import React, { useState } from 'react';

import { Dropdown, DropdownList } from "@patternfly/react-core/dist/esm/components/Dropdown";
import { MenuToggle } from "@patternfly/react-core/dist/esm/components/MenuToggle";
import { EllipsisVIcon } from '@patternfly/react-icons';

export const ActionsMenu = ({ label, id, isDisabled = false, children }: {
    label: string, id: string, isDisabled?: boolean, children: React.ReactNode
}) => {
    const [isOpen, setOpen] = useState(false);

    return (
        <Dropdown isOpen={isOpen} onOpenChange={setOpen} onSelect={() => setOpen(false)} popperProps={{ position: "end" }}
                  toggle={ref =>
                      <MenuToggle ref={ref} id={id} variant="plain" aria-label={label} isDisabled={isDisabled} isExpanded={isOpen}
                                  onClick={() => setOpen(!isOpen)}>
                          <EllipsisVIcon />
                      </MenuToggle>}>
            <DropdownList>{children}</DropdownList>
        </Dropdown>
    );
};
