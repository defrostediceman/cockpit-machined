/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The files of an extension, and those that this host has in their place */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { SearchInput } from "@patternfly/react-core/dist/esm/components/SearchInput";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';
import { superuser } from "superuser.js";

import { errorMessage } from '../helpers';
import { type Extension } from '../machinedApi/extensions';
import {
    type EtcLayers, type ShippedFile,
    hiddenBy, isHidden, isRestorable, readDifference, readImageFiles, restoreShipped,
} from '../machinedApi/extensionfiles';
import { useAction } from './dialogs';

const _ = cockpit.gettext;

/* A system extension can have thousands of files */
const SHOWN = 200;

const FileState = ({ file }: { file: ShippedFile }) => {
    switch (file.state) {
    case "used":
        return <Label color="green">{_("In use")}</Label>;
    case "changed":
        return <Label color="orange">{_("Changed on this host")}</Label>;
    case "same":
        return <Label color="orange">{_("Copied on this host, same content")}</Label>;
    case "deleted":
        return <Label color="orange">{file.by ? cockpit.format(_("Deleted on this host with $0"), "/" + file.by) : _("Deleted on this host")}</Label>;
    case "replaced":
        return <Label color="orange">{file.by ? cockpit.format(_("Replaced on this host by $0"), "/" + file.by) : _("Replaced on this host")}</Label>;
    case "covered":
        return <Label color="grey">{cockpit.format(_("$0 has it as well, and comes first"), file.by ?? "")}</Label>;
    }
};

export const RestoreDialog = ({ extension, layers, file, files, onDone }: {
    extension: Extension, layers: EtcLayers, file: ShippedFile, files: ShippedFile[], onDone: () => void
}) => {
    const action = useAction(onDone);
    const [difference, setDifference] = useState<string | null>(null);
    const wasDeleted = file.state == "deleted";
    // a directory comes back as a whole
    const back = files.filter(f => f.state == file.state && hiddenBy(f) == hiddenBy(file));

    useEffect(() => {
        if (file.state == "changed")
            readDifference(extension, layers, file).then(setDifference, () => setDifference(""));
    }, [extension, layers, file]);

    return (
        <Modal id="extensions-restore-dialog" isOpen position="top" variant="medium" onClose={action.close}>
            <ModalHeader title={_("Restore the file of the extension?")} />
            <ModalBody>
                <Stack hasGutter>
                    {action.error && <ModalError dialogError={_("The file could not be restored")} dialogErrorDetail={action.error} />}
                    <div>
                        {wasDeleted
                            ? cockpit.format(_("These were deleted on this host, and come back as $0 has them. From then on they get its updates."), extension.name)
                            : cockpit.format(_("The file of this host is deleted, and the one of $0 takes its place. From then on it gets the updates of $0."), extension.name)}
                    </div>
                    <List>
                        {back.slice(0, 10).map(f => <ListItem key={f.path} className="extensions-path">{"/" + f.path}</ListItem>)}
                        {back.length > 10 && <ListItem>{cockpit.format(_("and $0 more"), back.length - 10)}</ListItem>}
                    </List>
                    {file.state == "changed" && difference === null && <div className="extensions-subtle">{_("Comparing...")}</div>}
                    {difference &&
                        <div>
                            {_("What this host has changed, and is lost:")}
                            <pre id="extensions-restore-dialog-diff" className="extensions-diff">{difference}</pre>
                        </div>}
                    <div className="extensions-subtle">
                        {_("All configuration extensions are merged again for this. A service that has read the file already goes on with what it read until it is reloaded.")}
                    </div>
                </Stack>
            </ModalBody>
            <ModalFooter>
                <Button variant={wasDeleted ? "primary" : "warning"} id="extensions-restore-dialog-apply"
                        isDisabled={action.inProgress || (file.state == "changed" && difference === null)} isLoading={action.inProgress}
                        onClick={() => action.run(() => restoreShipped(layers, file))}>
                    {_("Restore")}
                </Button>
                <Button variant="link" isDisabled={action.inProgress} onClick={action.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* "shipped" is what is known of a configuration extension that is merged */
export const Files = ({ extension, layers, shipped, onDone }: {
    extension: Extension, layers: EtcLayers | null, shipped?: ShippedFile[] | null, onDone: () => void
}) => {
    const Dialogs = useDialogs();
    const [paths, setPaths] = useState<string[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const [filter, setFilter] = useState("");
    const key = `${extension.target} ${extension.changed}`;

    useEffect(() => {
        let current = true;
        setProblem(null);
        if (superuser.allowed) {
            readImageFiles(extension).then(
                files => { if (current) setPaths(files.map(f => f.path)); },
                ex => { if (current) setProblem(errorMessage(ex)); });
        }
        return () => { current = false };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    if (!superuser.allowed)
        return <p>{_("Administrative access is needed to look into the image")}</p>;
    if (problem)
        return <Alert isInline isPlain variant="danger" title={_("The image could not be read")}>{problem}</Alert>;
    if (!paths)
        return <p>{_("Loading...")}</p>;

    const known = shipped ? new Map(shipped.map(file => [file.path, file])) : null;
    const hidden = (path: string) => { const file = known?.get(path); return !!file && isHidden(file) };
    const matching = paths.filter(path => ("/" + path).includes(filter.trim()))
            .sort((a, b) => Number(hidden(b)) - Number(hidden(a)) || a.localeCompare(b));

    return (
        <Stack hasGutter className="extensions-files">
            {known && layers &&
                <div className="extensions-subtle">
                    {layers.kept
                        ? cockpit.format(_("Changes to /etc are kept in $0. A file that was changed or deleted there does not get the updates of the extension."), layers.local)
                        : layers.writable
                            ? _("Changes to /etc are lost when the extensions are merged again.")
                            : _("/etc is read-only while configuration extensions are merged.")}
                </div>}
            {paths.length > 10 &&
                <SearchInput className="extensions-files-filter" aria-label={_("Filter files")} placeholder={_("Filter files")}
                             value={filter} onChange={(_event, value) => setFilter(value)} onClear={() => setFilter("")} />}
            <ListingTable variant="compact"
                          aria-label={cockpit.format(_("Files of $0"), extension.name)}
                          emptyCaption={paths.length == 0 ? _("This extension has no files") : _("No files match")}
                          columns={known ? [_("File"), _("State"), { title: "", props: { screenReaderText: _("Actions") } }] : [_("File")]}
                          rows={matching.slice(0, SHOWN).map(path => {
                              const file = known?.get(path);
                              return {
                                  columns: [
                                      { title: "/" + path, props: { className: "extensions-path" } },
                                      ...known
                                          ? [
                                              { title: file ? <FileState file={file} /> : "" },
                                              {
                                                  title: file && layers?.kept && isRestorable(file) &&
                                                      <Button variant="secondary" size="sm" className="extensions-file-restore" isDisabled={!superuser.allowed}
                                                              onClick={() => Dialogs.show(
                                                                  <RestoreDialog extension={extension} layers={layers} file={file} files={shipped!} onDone={onDone} />)}>
                                                          {_("Restore")}
                                                      </Button>,
                                                  props: { className: "pf-v6-c-table__action" },
                                              },
                                          ]
                                          : [],
                                  ],
                                  props: { key: path, ...({ "data-file": "/" + path, "data-state": file?.state } as object) },
                              };
                          })} />
            {matching.length > SHOWN &&
                <div className="extensions-subtle">{cockpit.format(_("$0 of $1 files are shown. Use the filter to find others."), SHOWN, matching.length)}</div>}
        </Stack>
    );
};
