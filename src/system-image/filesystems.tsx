/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* Where changes can be made on this host, and for how long they last */

import React, { useEffect, useState } from 'react';
import cockpit from 'cockpit';

import { Alert } from "@patternfly/react-core/dist/esm/components/Alert";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";

import { ListingTable } from "cockpit-components-table.jsx";

import { type HostImage } from '../machinedApi/bootc';
import { type Directory, readFileSystems, withUsrOverlay } from '../machinedApi/imagefs';
import { errorMessage } from '../shared/util';

const _ = cockpit.gettext;

/* As they are on a host that has nothing of this set up */
const USUAL: Record<string, Directory["state"]> = { "/": "read-only", "/usr": "read-only", "/etc": "persistent", "/var": "persistent" };

const stateText = ({ path, state }: Directory): string => {
    switch (state) {
    case "read-only": return _("Read-only");
    case "persistent": return _("Persistent");
    case "transient": return path == "/var" ? _("Volatile") : _("Transient");
    }
};

function explain({ path, state, extensions }: Directory, { usrOverlay }: HostImage): string {
    const parts = [];
    if (path == "/usr" && usrOverlay?.writable && usrOverlay.persistent)
        parts.push(_("Writable for a hotfix. Changes are lost with the next update."));
    else if (state == "transient")
        parts.push(_("Changes are lost with the next reboot."));
    else if (state != USUAL[path])
        parts.push(USUAL[path] == "read-only" ? _("Usually read-only.") : _("Usually persistent."));
    if (extensions)
        parts.push(_("Contains merged extensions."));
    return parts.join(" ");
}

export const FileSystemsCard = ({ host }: { host: HostImage }) => {
    const [directories, setDirectories] = useState<Directory[] | null>(null);
    const [problem, setProblem] = useState<string | null>(null);

    // with every reading of the host, as /usr can be unlocked and extensions be merged at any time
    useEffect(() => {
        let current = true;
        readFileSystems().then(
            result => { if (current) { setDirectories(result.directories); setProblem(null) } },
            ex => { if (current) setProblem(errorMessage(ex)); });
        return () => { current = false };
    }, [host]);

    return (
        <Card id="system-image-filesystems" className="ct-card">
            <CardHeader>
                <CardTitle component="h2">{_("File systems")}</CardTitle>
            </CardHeader>
            <CardBody>
                {problem &&
                    <Alert isInline isPlain variant="danger" title={_("The file systems could not be read")}>{problem}</Alert>}
                {directories &&
                    <ListingTable variant="compact" aria-label={_("File systems")}
                                  columns={[_("Directory"), _("State"), { title: "", props: { screenReaderText: _("Details") } }]}
                                  rows={withUsrOverlay(directories, host.usrOverlay).map(directory => ({
                                      columns: [
                                          { title: directory.path },
                                          { title: <Label color={directory.state == USUAL[directory.path] ? "grey" : "orange"}>{stateText(directory)}</Label> },
                                          { title: explain(directory, host) },
                                      ],
                                      props: { key: directory.path, ...({ "data-directory": directory.path, "data-state": directory.state } as object) },
                                  }))} />}
            </CardBody>
        </Card>
    );
};
