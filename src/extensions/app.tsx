/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The system and configuration extensions of the host */

import React, { useCallback, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionCloseButton, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { Label } from "@patternfly/react-core/dist/esm/components/Label";
import { Page, PageSection } from "@patternfly/react-core/dist/esm/components/Page";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";

import { EmptyStatePanel } from "cockpit-components-empty-state.jsx";
import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { WithDialogs } from 'dialogs.jsx';
import { useEvent } from "hooks";
import { superuser } from "superuser.js";
import { distanceToNow } from 'timeformat';

import { Command } from '../shared/command';
import { useRefresh } from '../shared/refresh';
import { errorMessage, logDebug } from '../shared/util';
import {
    type Component, type Extension, type ExtensionStore,
    ADD_COMMAND, OWN_NAME, checkForUpdate, componentOf, filesOf, isPending, maskDurations, maskOf, mismatch, readComponents, readExtensions,
    refreshExtensions, removeCommand, turnOffCommand, turnOnCommand, updateComponent, versionOf,
} from '../machinedApi/extensions';
import { type EtcLayers, type Shipped, type ShippedFile, hiddenCount, readLayers, readShipped } from '../machinedApi/extensionfiles';
import { Files } from './files';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 10000;

superuser.reload_page_on_change();

interface Known {
    store: ExtensionStore;
    components: Component[];
    /* How /etc is put together, and what is in use of each configuration extension */
    layers: EtcLayers | null;
    shipped: Shipped;
}

async function readEtc(extensions: Extension[]): Promise<{ layers: EtcLayers | null, shipped: Shipped }> {
    try {
        const layers = await readLayers();
        return { layers, shipped: layers && superuser.allowed ? await readShipped(layers, extensions) : new Map() };
    } catch (ex) {
        // the rest of the page does not need it
        logDebug("cannot tell which files of /etc are in use", ex);
        return { layers: null, shipped: new Map() };
    }
}

function useExtensions() {
    const [known, setKnown] = useState<Known | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const latest = useRef(0);

    const refresh = useCallback(async () => {
        const turn = ++latest.current;
        try {
            const store = await readExtensions();
            const [components, etc] = await Promise.all([readComponents(store.extensions), readEtc(store.extensions)]);
            // only the newest look counts, however long the others take
            if (turn == latest.current) {
                setKnown({ store, components, ...etc });
                setProblem(null);
            }
        } catch (ex) {
            if (turn == latest.current)
                setProblem(errorMessage(ex));
        }
    }, []);

    useRefresh(refresh, REFRESH_INTERVAL);

    return { known, problem, refresh };
}

const State = ({ extension, store, files }: { extension: Extension, store: ExtensionStore, files: ShippedFile[] | null | undefined }) => {
    if (!extension.path)
        return <Label color="orange">{_("Removed, still merged")}</Label>;
    if (extension.masks.length > 0)
        return extension.merged ? <Label color="orange">{_("Off, still merged")}</Label> : <Label color="grey">{_("Off")}</Label>;
    if (extension.merged) {
        const hidden = hiddenCount(files);
        return (
            <Flex columnGap={{ default: 'columnGapXs' }}>
                <Label color="green">{_("Merged")}</Label>
                {hidden > 0 &&
                    <Label color="orange" className="extensions-hidden">
                        {cockpit.format(cockpit.ngettext("$0 file changed on this host", "$0 files changed on this host", hidden), hidden)}
                    </Label>}
            </Flex>
        );
    }
    if (mismatch(extension, store.host))
        return <Label color="red">{_("Not for this host")}</Label>;
    return <Label color="orange">{_("Not merged")}</Label>;
};

const Detail = ({ label, children }: { label: string, children: React.ReactNode }) => (
    <DescriptionListGroup>
        <DescriptionListTerm>{label}</DescriptionListTerm>
        <DescriptionListDescription className="extensions-path">{children}</DescriptionListDescription>
    </DescriptionListGroup>
);

const Details = ({ extension, store, component }: { extension: Extension, store: ExtensionStore, component?: Component }) => {
    const { release } = extension;
    const reason = mismatch(extension, store.host);
    const units = [release?.EXTENSION_RESTART_UNITS, release?.EXTENSION_RELOAD_OR_RESTART_UNITS].filter(Boolean).join(" ");
    const level = release?.[extension.class == "sysext" ? "SYSEXT_LEVEL" : "CONFEXT_LEVEL"];
    return (
        <DescriptionList isAutoFit>
            {reason && <Detail label={_("Not merged because")}>{reason}</Detail>}
            {extension.path && <Detail label={_("Path")}>{extension.path}</Detail>}
            {extension.target && extension.target != extension.path && <Detail label={_("Image")}>{extension.target}</Detail>}
            {extension.size !== null && <Detail label={_("Size")}>{cockpit.format_bytes(extension.size)}</Detail>}
            {extension.changed > 0 && <Detail label={_("Added")}>{distanceToNow(extension.changed * 1000)}</Detail>}
            {release?.ID &&
                <Detail label={_("Made for")}>
                    {release.ID == "_any" ? _("any system") : [release.ID, level ?? release.VERSION_ID, release.ARCHITECTURE].filter(Boolean).join(" ")}
                </Detail>}
            {units && <Detail label={_("Restarts")}>{units}</Detail>}
            {component && <Detail label={_("Updated by")}>{cockpit.format(_("systemd-sysupdate, component $0"), component.name)}</Detail>}
            {extension.masks.length > 0 && <Detail label={_("Turned off by")}>{extension.masks.join(", ")}</Detail>}
            {extension.path && !release &&
                <Detail label={_("Made for")}>
                    {superuser.allowed ? _("The image could not be read") : _("Administrative access is needed to look into the image")}
                </Detail>}
        </DescriptionList>
    );
};

/* How to turn an extension on or off and to remove it, which the page leaves to the terminal */
const Commands = ({ extension, component }: { extension: Extension, component?: Component }) => {
    const own = extension.class == "sysext" && extension.name == OWN_NAME;
    const off = extension.masks.length > 0;
    const durations = off ? [] : maskDurations(extension);
    const removable = !component && filesOf(extension).length > 0;
    return (
        <Stack hasGutter className="extensions-commands">
            {off || durations.length > 0 || removable
                ? _("Run these commands on the host. Services that run from the extension may stop working without it.")
                : _("This extension can be neither turned off nor removed.")}
            {own && !off &&
                <Alert isInline variant="warning" id="extensions-own-warning" title={_("This page is part of this extension and is removed with it")} />}
            <DescriptionList>
                {off && <Detail label={_("Turn on")}><Command>{turnOnCommand(extension)}</Command></Detail>}
                {durations.map(duration => (
                    <Detail key={duration} label={duration == "permanent" ? _("Turn off permanently") : _("Turn off until the next boot")}>
                        <Command>{turnOffCommand(extension, duration)}</Command>
                        {own && <>{_("To get this page back:")}<Command>{turnOnCommand({ ...extension, masks: [maskOf(extension, duration)] })}</Command></>}
                    </Detail>
                ))}
                {removable && <Detail label={_("Remove")}><Command>{removeCommand(extension)}</Command></Detail>}
            </DescriptionList>
            {removable && extension.target != extension.path && !filesOf(extension).includes(extension.target!) &&
                cockpit.format(_("Its image is kept elsewhere, in $0. What put it there may add this extension again if it was removed. Turn it off or change that configuration instead."), extension.target!)}
            {component && durations.length > 0 && _("An update would install this extension again if it was removed. Turn it off instead.")}
        </Stack>
    );
};

/* What the last check for updates of a component said: a version, null for none, or why it failed */
type Updates = Record<string, { version: string | null } | { error: string }>;

const ExtensionsPage = ({ known, problem, refresh }: { known: Known, problem: string | null, refresh: () => Promise<void> }) => {
    const { store, components, layers, shipped } = known;
    const [busy, setBusy] = useState<string | null>(null);
    const [failure, setFailure] = useState<{ title: string, detail: string } | null>(null);
    const [updates, setUpdates] = useState<Updates>({});
    const [reload, setReload] = useState(false);

    const pending = store.extensions.filter(e => isPending(e, store));
    const changeable = !!superuser.allowed && !busy;

    async function run(what: string, title: string, action: () => Promise<void>) {
        setBusy(what);
        setFailure(null);
        try {
            await action();
        } catch (ex) {
            setFailure({ title, detail: errorMessage(ex) });
        }
        await refresh();
        setBusy(null);
    }

    const onMerge = () => run("merge", _("The extensions could not be merged"), async () => {
        for (const extensionClass of ["sysext", "confext"] as const) {
            if (pending.some(e => e.class == extensionClass))
                await refreshExtensions(extensionClass);
        }
    });

    const onCheck = () => run("check", _("The check for updates failed"), async () => {
        const found = await Promise.all(components.map(async component => {
            try {
                return [component.name, { version: await checkForUpdate(component) }];
            } catch (ex) {
                return [component.name, { error: errorMessage(ex) }];
            }
        }));
        setUpdates(Object.fromEntries(found));
    });

    const onUpdate = (component: Component) => run("update-" + component.name, cockpit.format(_("The update of $0 failed"), component.name), async () => {
        const members = store.extensions.filter(e => componentOf(e, components) == component);
        await updateComponent(component, [...new Set(members.map(e => e.class))]);
        setUpdates(({ [component.name]: _done, ...others }) => others);
        if (members.some(e => e.class == "sysext" && e.name == OWN_NAME && e.masks.length == 0))
            setReload(true);
    });

    const rows: ListingTableRowProps[] = store.extensions.map(extension => {
        const key = `${extension.class}-${extension.name}`;
        const component = componentOf(extension, components);
        const update = component && updates[component.name];
        const files = extension.class == "confext" && extension.merged ? shipped.get(extension.name) : undefined;

        let updateText: React.ReactNode = null;
        if (component && update && "version" in update && update.version) {
            updateText = (
                <Button variant="secondary" size="sm" id={`extensions-${key}-update`} isDisabled={!changeable}
                        isLoading={busy == "update-" + component.name} onClick={() => onUpdate(component)}>
                    {cockpit.format(_("Update to $0"), update.version)}
                </Button>
            );
        } else if (update && "version" in update) {
            updateText = _("Up to date");
        } else if (update) {
            updateText = <span title={update.error}>{_("Check failed")}</span>;
        } else if (component) {
            updateText = <span className="extensions-subtle">{_("Not checked")}</span>;
        }

        return {
            columns: [
                { title: extension.name, header: true, props: { modifier: "breakWord" } },
                { title: extension.class == "sysext" ? _("System") : _("Configuration") },
                { title: versionOf(extension) ?? component?.version ?? "" },
                { title: <State extension={extension} store={store} files={files} /> },
                { title: updateText },
            ],
            expandedContent: <ListingPanel tabRenderers={[
                { name: _("Details"), renderer: Details, data: { extension, store, component } },
                ...extension.path ? [{ name: _("Commands"), renderer: Commands, data: { extension, component } }] : [],
                ...extension.path ? [{ name: _("Files"), renderer: Files, data: { extension, layers, shipped: files } }] : [],
            ]} />,
            props: { key, ...({ "data-row-id": key, "data-row-name": extension.name } as object) },
        };
    });

    const actions = components.length > 0 &&
        <Button variant="secondary" id="extensions-check" isDisabled={!changeable} isLoading={busy == "check"} onClick={onCheck}>
            {_("Check for updates")}
        </Button>;

    return (
        <Page id="extensions" className="pf-m-no-sidebar">
            <PageSection hasBodyWrapper={false}>
                <Stack hasGutter>
                    {problem &&
                        <Alert isInline variant="danger" id="extensions-problem"
                               title={_("The extensions could not be read. The information shown may be out of date.")}>
                            {problem}
                        </Alert>}
                    {superuser.allowed === false &&
                        <Alert isInline variant="info" id="extensions-limited"
                               title={_("Administrative access is needed to change extensions.")} />}
                    {failure &&
                        <Alert isInline variant="danger" id="extensions-failure" title={failure.title}
                               actionClose={<AlertActionCloseButton onClose={() => setFailure(null)} />}>
                            {failure.detail}
                        </Alert>}
                    {reload &&
                        <Alert isInline variant="success" id="extensions-reload" title={_("These pages were updated")}
                               actionLinks={<AlertActionLink onClick={() => window.location.reload()}>{_("Reload")}</AlertActionLink>}>
                            {_("The previous version is still shown.")}
                        </Alert>}
                    {pending.length > 0 && !busy &&
                        <Alert isInline variant="warning" id="extensions-pending" title={_("Not all changes are merged yet")}
                               actionLinks={
                                   <AlertActionLink id="extensions-merge" isDisabled={!changeable} onClick={onMerge}>
                                       {_("Merge now")}
                                   </AlertActionLink>}>
                            {pending.map(e => e.name).join(", ")}
                        </Alert>}
                    <Card id="extensions-list" className="ct-card">
                        <CardHeader actions={{ actions }}>
                            <CardTitle component="h2">{_("Extensions")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <ListingTable variant="compact"
                                          aria-label={_("Extensions")}
                                          emptyCaption={_("No extensions are installed")}
                                          columns={[_("Name"), _("Type"), _("Version"), _("State"), _("Updates")]}
                                          rows={rows} />
                            <div id="extensions-add">
                                {_("To add a system extension, run this command on the host with the address of its image and its name. A signed SHA256SUMS file has to be next to the image.")}
                                <Command>{ADD_COMMAND}</Command>
                            </div>
                        </CardBody>
                    </Card>
                </Stack>
            </PageSection>
        </Page>
    );
};

export const ExtensionsApp = () => {
    useEvent(superuser, "changed");
    const { known, problem, refresh } = useExtensions();

    if (!known) {
        return (
            <Page className="pf-m-no-sidebar">
                <PageSection hasBodyWrapper={false}>
                    {problem
                        ? <EmptyStatePanel title={_("The extensions of this host could not be read")} paragraph={problem} />
                        : <EmptyStatePanel title={_("Loading...")} loading />}
                </PageSection>
            </Page>
        );
    }
    return (
        <WithDialogs>
            <ExtensionsPage known={known} problem={problem} refresh={refresh} />
        </WithDialogs>
    );
};
