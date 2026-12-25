/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The directories of the host that a virtual machine has */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Checkbox } from "@patternfly/react-core/dist/esm/components/Checkbox";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { HelperText, HelperTextItem } from "@patternfly/react-core/dist/esm/components/HelperText";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";

import { FileAutoComplete } from "cockpit-components-file-autocomplete.jsx";
import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';

import type { Machine } from '../../types';
import { errorMessage, isVm, machineId } from '../../helpers';
import { type Share, canShare, getVmSettings, validMountPoint, vmAddShare, vmConfigure } from '../../machinedApi/engine';
import { vmConfigProblem } from './machineActions.jsx';
import { ActionDialog, AfterShutdown } from './vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

const AddShareDialog = ({ machine, onDone } : { machine: Machine, onDone: () => void }) => {
    const [source, setSource] = useState("");
    const [target, setTarget] = useState("");
    const [readOnly, setReadOnly] = useState(false);
    const [possible, setPossible] = useState(true);

    useEffect(() => { canShare().then(setPossible) }, []);

    // the field for files ends a directory with a slash
    const path = source.replace(/(.)\/+$/, "$1");
    const mountPoint = target.trim() || path;
    const targetProblem = !path || validMountPoint(mountPoint) ? null : _("Enter an absolute path other than /");

    return (
        <ActionDialog id="vm-add-share-dialog" title={cockpit.format(_("Share a directory with $0"), machine.name)}
                      failure={_("The directory could not be shared")} actionLabel={_("Share")} onDone={onDone}
                      problem={!possible || !path.startsWith("/") ? _("Select a directory") : targetProblem}
                      action={() => vmAddShare(machine, { source: path, target: mountPoint, readOnly })}>
            <AfterShutdown machine={machine} />
            {!possible &&
                <Alert id="vm-share-missing" variant="warning" isInline title={_("virtiofsd is not installed on this host")}>
                    {_("systemd-vmspawn needs it to share directories.")}
                </Alert>}
            <FormGroup label={_("Directory on the host")} fieldId="vm-share-source">
                <FileAutoComplete id="vm-share-source" superuser="try" onlyDirectories
                                  onChange={value => setSource(value ?? "")} />
            </FormGroup>
            <FormGroup label={_("Mount point")} fieldId="vm-share-target">
                <TextInput id="vm-share-target" value={target} placeholder={path || _("The same path")}
                           validated={targetProblem ? "error" : "default"} onChange={(_ev, value) => setTarget(value)} />
                <HelperText>
                    <HelperTextItem variant={targetProblem ? "error" : "default"}>
                        {targetProblem ?? _("Guests with systemd mount the directory there when they start. In others, mount it by its tag.")}
                    </HelperTextItem>
                </HelperText>
            </FormGroup>
            <Checkbox id="vm-share-read-only" label={_("Read-only")} isChecked={readOnly}
                      description={_("Otherwise root in the virtual machine can change everything in the directory, with any owner.")}
                      onChange={(_ev, checked) => setReadOnly(checked)} />
        </ActionDialog>
    );
};

export const SharesCard = ({ machine } : { machine: Machine }) => {
    const id = machineId(machine);
    const Dialogs = useDialogs();
    const [shares, setShares] = useState<Share[] | null>(null);
    const canEdit = isVm(machine) && !!machine.image && machine.connectionName == "system" && !machine.guest;

    const load = () => {
        getVmSettings(machine).then(s => setShares(s.shares), ex => console.warn("Failed to get VM settings:", errorMessage(ex)));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(load, [machine.name, machine.connectionName, machine.state]);

    if (!shares || (!canEdit && shares.length == 0))
        return null;

    return (
        <Card id={`${id}-shares`} className="shares-card">
            <CardHeader actions={{
                actions: canEdit &&
                    <Button id={`${id}-share-add`} variant="secondary" isDisabled={vmConfigProblem() !== null}
                            onClick={() => Dialogs.show(<AddShareDialog machine={machine} onDone={load} />)}>
                        {_("Share directory")}
                    </Button>
            }}>
                <CardTitle component="h2">{_("Shared directories")}</CardTitle>
            </CardHeader>
            <ListingTable variant="compact" aria-label={_("Shared directories")}
                          emptyCaption={_("No directories of the host are shared with this virtual machine")}
                          columns={[_("Directory on the host"), _("Mount point"), _("Access"), _("Tag"), { title: "", props: { screenReaderText: _("Actions") } }]}
                          rows={shares.map((share, index) => ({
                              columns: [
                                  { title: <span id={`${id}-share-${index}-source`}>{share.source}</span> },
                                  { title: share.target },
                                  { title: share.readOnly ? _("Read-only") : _("Writeable") },
                                  // systemd-vmspawn counts them
                                  { title: `mnt${index}` },
                                  {
                                      title: canEdit &&
                                          <Button id={`${id}-share-${index}-remove`} variant="secondary" size="sm" isDanger isDisabled={vmConfigProblem() !== null}
                                                  onClick={() => Dialogs.show(
                                                      <ActionDialog id="vm-remove-share-dialog" title={cockpit.format(_("Stop sharing with $0?"), machine.name)}
                                                                    failure={_("The setting could not be saved")} actionLabel={_("Stop sharing")} danger onDone={load}
                                                                    action={() => vmConfigure(machine.name, { removeShare: share.arg })}>
                                                          <AfterShutdown machine={machine} />
                                                          <FormGroup label={_("Directory on the host")} hasNoPaddingTop>{share.source}</FormGroup>
                                                          {_("The files in it are kept.")}
                                                      </ActionDialog>)}>
                                              {_("Remove")}
                                          </Button>,
                                      props: { className: "pf-v6-c-table__action" },
                                  },
                              ],
                              props: { key: share.arg },
                          }))} />
        </Card>
    );
};
