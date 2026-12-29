/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

import React, { useCallback, useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardHeader, CardTitle } from '@patternfly/react-core/dist/esm/components/Card';
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { TextInput } from "@patternfly/react-core/dist/esm/components/TextInput";
import { Tooltip } from "@patternfly/react-core/dist/esm/components/Tooltip";
import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';
import * as timeformat from 'timeformat';

import type { Machine } from '../../types';
import { errorMessage, machineId } from '../../helpers';
import { type ExtraDisk, getVmSettings, vmOwnsDisk } from '../../machinedApi/engine';
import {
    type VmSnapshot, ownsImage, vmSnapshotCreate, vmSnapshotDelete, vmSnapshotRestore, vmSnapshots
} from '../../machinedApi/vmstorage';
import { ActionDialog } from './vmDeviceDialogs.jsx';

const _ = cockpit.gettext;

const fileName = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/* The disks that are not in a snapshot, as they do not belong to the VM */
const OtherDisks = ({ disks } : { disks: ExtraDisk[] }) => disks.length > 0 &&
    <Alert id="vm-snapshot-other-disks" variant="warning" isInline title={_("Disks not included in the snapshot")}>
        {disks.map(disk => <div key={disk.arg}>{disk.path}</div>)}
    </Alert>;

const CreateSnapshotDialog = ({ machine, onDone } : { machine: Machine, onDone: () => void }) => {
    const [description, setDescription] = useState("");
    const [disks, setDisks] = useState<ExtraDisk[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);

    useEffect(() => {
        getVmSettings(machine).then(s => setDisks(s.disks), ex => setProblem(errorMessage(ex)));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const owned = (disks ?? []).filter(disk => vmOwnsDisk(machine.name, disk));
    return (
        <ActionDialog id="vm-snapshot-dialog" title={cockpit.format(_("Create snapshot of $0"), machine.name)}
                      failure={_("Snapshot could not be created")} actionLabel={_("Create")}
                      problem={problem ?? (disks ? null : _("Loading"))} onDone={onDone}
                      action={() => vmSnapshotCreate(machine.name, description, owned.map(disk => fileName(disk.path)))}>
            {problem && <Alert variant="danger" isInline title={_("The disks of the VM could not be read")}>{problem}</Alert>}
            <OtherDisks disks={(disks ?? []).filter(disk => !owned.includes(disk))} />
            <FormGroup label={_("Description")} fieldId="vm-snapshot-description">
                <TextInput id="vm-snapshot-description" value={description} maxLength={200}
                           onChange={(_ev, value) => setDescription(value)} />
            </FormGroup>
            {machine.running
                ? <Alert variant="info" isInline title={_("The snapshot contains the disks, not the memory")}>
                    {_("Restoring it is like starting after a power cut: unsaved work is lost. For a clean snapshot, power off the VM first. The VM pauses for a moment, or longer if the disks of the host are busy.")}
                </Alert>
                : <p>{_("The VM cannot be started until the snapshot is complete.")}</p>}
            <p>{_("On some file systems, such as ext4, this makes a full copy of the disks.")}</p>
        </ActionDialog>
    );
};

interface SnapshotDialogProps { machine: Machine, snapshot: VmSnapshot, onDone: () => void }

const RestoreSnapshotDialog = ({ machine, snapshot, onDone } : SnapshotDialogProps) =>
    <ActionDialog id="vm-snapshot-restore-dialog" title={cockpit.format(_("Restore $0 from this snapshot?"), machine.name)}
                  failure={_("Snapshot could not be restored")} actionLabel={_("Restore")} danger onDone={onDone}
                  action={() => vmSnapshotRestore(machine.name, snapshot.id)}>
        <p>{cockpit.format(_("All changes on the disks since $0 are lost. Create a snapshot first to keep them."),
                           timeformat.dateTime(snapshot.created))}</p>
        <p>{_("CPU, memory and network settings and disks added later do not change.")}</p>
    </ActionDialog>;

const DeleteSnapshotDialog = ({ machine, snapshot, onDone } : SnapshotDialogProps) =>
    <ActionDialog id="vm-snapshot-delete-dialog" title={_("Delete snapshot?")}
                  failure={_("Snapshot could not be deleted")} actionLabel={_("Delete")} danger onDone={onDone}
                  action={() => vmSnapshotDelete(machine.name, snapshot.id)}>
        <p>{cockpit.format(_("The snapshot of $0 is deleted. The VM does not change."),
                           timeformat.dateTime(snapshot.created))}</p>
    </ActionDialog>;

export const SnapshotsCard = ({ machine } : { machine: Machine }) => {
    const id = machineId(machine);
    const Dialogs = useDialogs();
    const [snapshots, setSnapshots] = useState<VmSnapshot[] | null>(null);
    const [error, setError] = useState<string | null>(null);
    const shown = ownsImage(machine);

    const load = useCallback(() => {
        if (shown)
            vmSnapshots(machine.name).then(found => { setSnapshots(found); setError(null) }, ex => setError(errorMessage(ex)));
    }, [machine.name, shown]);
    useEffect(load, [load, machine.state]);

    if (!shown)
        return null;

    const restoreButton = (snapshot: VmSnapshot, index: number) => {
        const button = (
            <Button id={`${id}-snapshot-${index}-restore`} variant="secondary" size="sm" isAriaDisabled={!!machine.running}
                    onClick={() => Dialogs.show(<RestoreSnapshotDialog machine={machine} snapshot={snapshot} onDone={load} />)}>
                {_("Restore")}
            </Button>
        );
        return machine.running ? <Tooltip content={_("Power off the VM to restore a snapshot")}>{button}</Tooltip> : button;
    };

    return (
        <Card id={`${id}-snapshots`} className="snapshots-card">
            <CardHeader actions={{
                actions: <Button id={`${id}-snapshot-create`} variant="secondary" isDisabled={!!error}
                                 onClick={() => Dialogs.show(<CreateSnapshotDialog machine={machine} onDone={load} />)}>
                    {_("Create snapshot")}
                </Button>
            }}>
                <CardTitle component="h2">{_("Snapshots")}</CardTitle>
            </CardHeader>
            {error && <Alert variant="warning" isInline title={_("Snapshots could not be listed")}>{error}</Alert>}
            <ListingTable variant="compact" aria-label={_("Snapshots")}
                          emptyCaption={_("No snapshots")}
                          columns={[_("Created"), _("Description"), _("Size"), { title: "", props: { "aria-label": _("Actions") } }]}
                          rows={(snapshots ?? []).map((snapshot, index) => ({
                              columns: [
                                  { title: timeformat.dateTime(snapshot.created) },
                                  { title: <span id={`${id}-snapshot-${index}-description`}>{snapshot.description}</span> },
                                  { title: cockpit.format_bytes(snapshot.size, { base2: true }) },
                                  {
                                      title: <>
                                          {restoreButton(snapshot, index)}
                                          <Button id={`${id}-snapshot-${index}-delete`} variant="secondary" size="sm" isDanger
                                                  onClick={() => Dialogs.show(<DeleteSnapshotDialog machine={machine} snapshot={snapshot} onDone={load} />)}>
                                              {_("Delete")}
                                          </Button>
                                      </>,
                                      props: { className: "pf-v6-c-table__action" },
                                  },
                              ],
                              props: { key: snapshot.id },
                          }))} />
        </Card>
    );
};
