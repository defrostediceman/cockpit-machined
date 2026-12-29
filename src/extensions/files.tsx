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

import { ListingTable } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';
import { superuser } from "superuser.js";

import { Command } from '../shared/command';
import { errorMessage } from '../shared/util';
import { type Extension } from '../machinedApi/extensions';
import {
    type EtcLayers, type ShippedFile,
    hiddenBy, isHidden, isRestorable, readDifference, readImageFiles, restoreCommand,
} from '../machinedApi/extensionfiles';

const _ = cockpit.gettext;

/* A system extension can have thousands of files */
const SHOWN = 200;

const FileState = ({ file }: { file: ShippedFile }) => {
    switch (file.state) {
    case "used":
        return <Label color="green">{_("In use")}</Label>;
    case "changed":
        return <Label color="orange">{_("Changed on the host")}</Label>;
    case "same":
        return <Label color="orange">{_("Copied on the host, same content")}</Label>;
    case "deleted":
        return <Label color="orange">{file.by ? cockpit.format(_("Deleted on the host with $0"), "/" + file.by) : _("Deleted on the host")}</Label>;
    case "replaced":
        return <Label color="orange">{file.by ? cockpit.format(_("Replaced on the host by $0"), "/" + file.by) : _("Replaced on the host")}</Label>;
    case "covered":
        return <Label color="grey">{cockpit.format(_("Overridden by $0"), file.by ?? "")}</Label>;
    }
};

export const RestoreDialog = ({ extension, layers, file, files }: {
    extension: Extension, layers: EtcLayers, file: ShippedFile, files: ShippedFile[]
}) => {
    const Dialogs = useDialogs();
    const [difference, setDifference] = useState<string | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const wasDeleted = file.state == "deleted";
    // a directory comes back as a whole
    const back = files.filter(f => f.state == file.state && hiddenBy(f) == hiddenBy(file));

    useEffect(() => {
        if (file.state == "changed")
            readDifference(extension, layers, file).then(setDifference, ex => { setProblem(errorMessage(ex)); setDifference("") });
    }, [extension, layers, file]);

    return (
        <Modal id="extensions-restore-dialog" isOpen position="top" variant="medium" onClose={Dialogs.close}>
            <ModalHeader title={_("Restore from the extension")} />
            <ModalBody>
                <Stack hasGutter>
                    <div>
                        {wasDeleted
                            ? cockpit.format(_("These files were deleted on the host. The command restores them from $0. They then receive updates again."), extension.name)
                            : cockpit.format(_("The command moves the file of the host to /root and uses the file from $0. That file then receives updates."), extension.name)}
                    </div>
                    <List>
                        {back.slice(0, 10).map(f => <ListItem key={f.path} className="extensions-path">{"/" + f.path}</ListItem>)}
                        {back.length > 10 && <ListItem>{cockpit.format(_("and $0 more"), back.length - 10)}</ListItem>}
                    </List>
                    {file.state == "changed" && difference === null && <div className="extensions-subtle">{_("Comparing...")}</div>}
                    {difference &&
                        <div>
                            {_("Changes on the host that will no longer apply:")}
                            <pre id="extensions-restore-dialog-diff" className="extensions-diff">{difference}</pre>
                        </div>}
                    {problem &&
                        <Alert isInline isPlain variant="warning" title={_("The files could not be compared")}>{problem}</Alert>}
                    {(file.state != "changed" || difference !== null) &&
                        <div>
                            {_("Run this command on the host:")}
                            <Command id="extensions-restore-dialog-command">{restoreCommand(layers, file)}</Command>
                        </div>}
                    <div className="extensions-subtle">
                        {_("This merges all configuration extensions again. Reload or restart the services that use the file.")}
                    </div>
                </Stack>
            </ModalBody>
            <ModalFooter>
                <Button variant="secondary" onClick={Dialogs.close}>{_("Close")}</Button>
            </ModalFooter>
        </Modal>
    );
};

/* "shipped" is what is known of a configuration extension that is merged */
export const Files = ({ extension, layers, shipped }: {
    extension: Extension, layers: EtcLayers | null, shipped?: ShippedFile[] | null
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
        return <p>{_("Administrative access is needed to read the image")}</p>;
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
                        ? cockpit.format(_("Changes to /etc are kept in $0. Changed or deleted files do not receive updates from the extension."), layers.local)
                        : layers.writable
                            ? _("Changes to /etc are lost when the extensions are merged again.")
                            : _("/etc is read-only while configuration extensions are merged.")}
                </div>}
            {paths.length > 10 &&
                <SearchInput className="extensions-files-filter" aria-label={_("Filter files")} placeholder={_("Filter files")}
                             value={filter} onChange={(_event, value) => setFilter(value)} onClear={() => setFilter("")} />}
            <ListingTable variant="compact"
                          aria-label={cockpit.format(_("Files of $0"), extension.name)}
                          emptyCaption={paths.length == 0 ? _("This extension has no files") : _("No files match the filter")}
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
                                                                  <RestoreDialog extension={extension} layers={layers} file={file} files={shipped!} />)}>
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
