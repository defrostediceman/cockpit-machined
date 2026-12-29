/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The USB devices of the host that a virtual machine has */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { FormSelect, FormSelectOption } from "@patternfly/react-core/dist/esm/components/FormSelect";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";

import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';

import type { Machine } from '../../types';
import { errorMessage, isVm, machineId } from '../../helpers';
import { canUsb, getVmSettings, listHostUsb, vmAddUsb, vmConfigure } from '../../machinedApi/engine';
import { type HostUsbDevice, type UsbDevice, usbOverlap } from '../../machinedApi/vmusb';
import { vmConfigProblem } from './machineActions.jsx';
import { ActionDialog } from './vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

const AddUsbDialog = ({ machine, onDone } : { machine: Machine, onDone: () => void }) => {
    const [devices, setDevices] = useState<HostUsbDevice[]>([]);
    const [selected, setSelected] = useState("");
    const [possible, setPossible] = useState(true);

    useEffect(() => {
        canUsb().then(setPossible);
        listHostUsb().then(setDevices, ex => console.warn("Failed to list USB devices:", errorMessage(ex)));
    }, []);

    const device = devices.find(d => d.port == selected);
    // the numbers do not tell equal ones apart
    const equal = devices.filter(d => d.id == device?.id).length > 1;

    return (
        <ActionDialog id="vm-add-usb-dialog" title={cockpit.format(_("Add USB device to $0"), machine.name)}
                      failure={_("The USB device could not be added")} actionLabel={_("Add")} restart={machine} onDone={onDone}
                      problem={!possible || !device}
                      action={async () => { if (device) await vmAddUsb(machine.name, { id: device.id, port: equal ? device.port : undefined }); }}>
            {!possible &&
                <Alert id="vm-usb-missing" variant="warning" isInline title={_("QEMU on the host does not support USB devices")}>
                    {_("Install qemu-device-usb-host to add USB devices.")}
                </Alert>}
            <Alert variant="warning" isInline title={_("The host loses the device when the VM starts")}>
                {_("Do not choose a device that the host needs, such as a network adapter or a mounted disk.")}
            </Alert>
            <FormGroup label={_("Device")} fieldId="vm-usb-device">
                <FormSelect id="vm-usb-device" value={selected} onChange={(_ev, value) => setSelected(value)}>
                    <FormSelectOption value="" isPlaceholder label={devices.length > 0 ? _("Choose a device") : _("No USB devices are plugged in")} />
                    {devices.map(d =>
                        <FormSelectOption key={d.port} value={d.port}
                                          label={cockpit.format(_("$0 ($1), port $2"), d.name, d.id, d.port)} />)}
                </FormSelect>
                {device &&
                    <HelperText>
                        <HelperTextItem id="vm-usb-help">
                            {equal
                                ? _("The host has another device of this kind, so the VM only gets the one in this port. Keep it in this port.")
                                : _("The VM gets any device of this kind, in any port, also if plugged in later.")}
                        </HelperTextItem>
                    </HelperText>}
            </FormGroup>
        </ActionDialog>
    );
};

export const UsbCard = ({ machine } : { machine: Machine }) => {
    const id = machineId(machine);
    const Dialogs = useDialogs();
    const [usb, setUsb] = useState<UsbDevice[] | null>(null);
    const [devices, setDevices] = useState<HostUsbDevice[]>([]);
    const canEdit = isVm(machine) && !!machine.image && machine.connectionName == "system" && !machine.guest;

    const load = () => {
        getVmSettings(machine).then(s => setUsb(s.usb), ex => console.warn("Failed to get VM settings:", errorMessage(ex)));
        listHostUsb().then(setDevices, ex => console.warn("Failed to list USB devices:", errorMessage(ex)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(load, [machine.name, machine.connectionName, machine.state]);

    if (!usb || !canEdit)
        return null;

    const name = (device: UsbDevice) => devices.find(d => usbOverlap(d, device))?.name;

    return (
        <Card id={`${id}-usb`} className="usb-card">
            <CardHeader actions={{
                actions:
                    <Button id={`${id}-usb-add`} variant="secondary" isDisabled={vmConfigProblem() !== null}
                            onClick={() => Dialogs.show(<AddUsbDialog machine={machine} onDone={load} />)}>
                        {_("Add USB device")}
                    </Button>
            }}>
                <CardTitle component="h2">{_("USB devices")}</CardTitle>
            </CardHeader>
            <ListingTable variant="compact" aria-label={_("USB devices")}
                          emptyCaption={_("No USB devices")}
                          columns={[_("Device"), _("ID"), _("Port"), { title: "", props: { screenReaderText: _("Actions") } }]}
                          rows={usb.map((device, index) => ({
                              columns: [
                                  { title: <span id={`${id}-usb-${index}-name`}>{name(device) ?? _("Not plugged in")}</span> },
                                  { title: device.id },
                                  { title: device.port ?? _("Any") },
                                  {
                                      title:
                                          <Button id={`${id}-usb-${index}-remove`} variant="secondary" size="sm" isDanger isDisabled={vmConfigProblem() !== null}
                                                  onClick={() => Dialogs.show(
                                                      <ActionDialog id="vm-remove-usb-dialog" title={cockpit.format(_("Remove USB device from $0?"), machine.name)}
                                                                    failure={_("The USB device could not be removed")} actionLabel={_("Remove")} danger restart={machine} onDone={load}
                                                                    action={async () => vmConfigure(machine.name, { usb: (await getVmSettings(machine)).usb.filter(other => !usbOverlap(other, device)) })}>
                                                          <FormGroup label={_("Device")} hasNoPaddingTop>{name(device) ?? device.id}</FormGroup>
                                                      </ActionDialog>)}>
                                              {_("Remove")}
                                          </Button>,
                                      props: { className: "pf-v6-c-table__action" },
                                  },
                              ],
                              props: { key: device.id + device.port },
                          }))} />
        </Card>
    );
};
