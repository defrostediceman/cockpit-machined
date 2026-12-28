/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The address of a container on a bridge, in the dialogs that choose its network */

import React from 'react';
import cockpit from 'cockpit';

import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FormHelper } from 'cockpit-components-form-helper.jsx';

import type { FixedAddress } from '../machinedApi/containers';

const _ = cockpit.gettext;

export const NO_ADDRESS: FixedAddress = { address: "", gateway: "", dns: "" };

export const FixedAddressFields = ({ id, value, onChange }: {
    id: string,
    value: FixedAddress,
    onChange: (value: FixedAddress) => void,
}) => {
    const field = (name: keyof FixedAddress, label: string, placeholder: string, helper: string) =>
        <FormGroup fieldId={`${id}-${name}`} label={label}>
            <TextInput id={`${id}-${name}`} value={value[name]} placeholder={placeholder}
                       onChange={(_event, text) => onChange({ ...value, [name]: text })} />
            <FormHelper fieldId={`${id}-${name}`} helperText={helper} />
        </FormGroup>;

    return (
        <>
            {field("address", _("IP address"), _("Automatic (DHCP)"), _("Leave this empty for DHCP, or enter a fixed address with prefix length, such as 192.0.2.10/24."))}
            {value.address.trim() && <>
                {field("gateway", _("Gateway"), "", _("Without a gateway, the container only reaches its own network."))}
                {field("dns", _("DNS servers"), "", _("Addresses, with spaces between them"))}
            </>}
        </>
    );
};
