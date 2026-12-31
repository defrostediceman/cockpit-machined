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
import { takesExtensions } from '../machinedApi/imagefs';
import { Files } from './files';

const _ = cockpit.gettext;

const REFRESH_INTERVAL = 10000;

superuser.reload_page_on_change();

interface Known {
    store: ExtensionStore;
    components: Component[];
    /* Where this host cannot have extensions merged */
    blocked: Extension["class"][];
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

const DIRECTORY = { sysext: "/usr", confext: "/etc" };

async function readBlocked(): Promise<Extension["class"][]> {
    const mountinfo = await cockpit.spawn(["cat", "/proc/self/mountinfo"], { err: "message" });
    return (["sysext", "confext"] as const).filter(c => !takesExtensions(mountinfo, DIRECTORY[c]));
}

function useExtensions() {
    const [known, setKnown] = useState<Known | null>(null);
    const [problem, setProblem] = useState<string | null>(null);
    const latest = useRef(0);

    const refresh = useCallback(async () => {
        const turn = ++latest.current;
        try {
            const store = await readExtensions();
            const [components, etc, blocked] = await Promise.all([readComponents(store.extensions), readEtc(store.extensions), readBlocked()]);
            // only the newest look counts, however long the others take
            if (turn == latest.current) {
                setKnown({ store, components, blocked, ...etc });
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
        return <Label color="orange">{_("Deleted, still merged")}</Label>;
    if (extension.masks.length > 0)
        return extension.merged ? <Label color="orange">{_("Off, still merged")}</Label> : <Label color="grey">{_("Off")}</Label>;
    if (extension.merged) {
        const hidden = hiddenCount(files);
        return (
            <Flex columnGap={{ default: 'columnGapXs' }}>
                <Label color="green">{_("Merged")}</Label>
                {hidden > 0 &&
                    <Label color="orange" className="extensions-hidden">
                        {cockpit.format(cockpit.ngettext("$0 file changed on the host", "$0 files changed on the host", hidden), hidden)}
                    </Label>}
            </Flex>
        );
    }
    if (mismatch(extension, store.host))
        return <Label color="red">{_("Not compatible")}</Label>;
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
            {reason && <Detail label={_("Not compatible")}>{reason}</Detail>}
            {extension.path && <Detail label={_("Path")}>{extension.path}</Detail>}
            {extension.target && extension.target != extension.path && <Detail label={_("Image")}>{extension.target}</Detail>}
            {extension.size !== null && <Detail label={_("Size")}>{cockpit.format_bytes(extension.size)}</Detail>}
            {extension.changed > 0 && <Detail label={_("Added")}>{distanceToNow(extension.changed * 1000)}</Detail>}
            {release?.ID &&
                <Detail label={_("Compatible with")}>
                    {release.ID == "_any" ? _("Any system") : [release.ID, level ?? release.VERSION_ID, release.ARCHITECTURE].filter(Boolean).join(" ")}
                </Detail>}
            {units && <Detail label={_("Restarted services")}>{units}</Detail>}
            {component && <Detail label={_("Updated by")}>{cockpit.format(_("systemd-sysupdate, component $0"), component.name)}</Detail>}
            {extension.masks.length > 0 && <Detail label={_("Turned off by")}>{extension.masks.join(", ")}</Detail>}
            {extension.path && !release &&
                <Detail label={_("Compatible with")}>
                    {superuser.allowed ? _("The image could not be read") : _("Administrative access is needed to read the image")}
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
                ? _("Run these commands on the host. Without the extension, its services may stop working.")
                : _("This extension cannot be turned off or deleted.")}
            {own && !off &&
                <Alert isInline variant="warning" id="extensions-own-warning" title={_("This page is part of the extension and is not available without it")} />}
            <DescriptionList>
                {off && <Detail label={_("Turn on")}><Command>{turnOnCommand(extension)}</Command></Detail>}
                {durations.map(duration => (
                    <Detail key={duration} label={duration == "permanent" ? _("Turn off permanently") : _("Turn off until the next reboot")}>
                        <Command>{turnOffCommand(extension, duration)}</Command>
                        {own && <>{_("To restore this page:")}<Command>{turnOnCommand({ ...extension, masks: [maskOf(extension, duration)] })}</Command></>}
                    </Detail>
                ))}
                {removable && <Detail label={_("Delete")}><Command>{removeCommand(extension)}</Command></Detail>}
            </DescriptionList>
            {removable && extension.target != extension.path && !filesOf(extension).includes(extension.target!) &&
                cockpit.format(_("The image is stored in $0. The tool that manages it may add a deleted extension again. Turn the extension off or change that tool instead."), extension.target!)}
            {component && durations.length > 0 && _("An update installs a deleted extension again. Turn it off instead.")}
        </Stack>
    );
};

/* What the last check for updates of a component said: a version, null for none, or why it failed */
type Updates = Record<string, { version: string | null } | { error: string }>;

const ExtensionsPage = ({ known, problem, refresh }: { known: Known, problem: string | null, refresh: () => Promise<void> }) => {
    const { store, components, blocked, layers, shipped } = known;
    const [busy, setBusy] = useState<string | null>(null);
    const [failure, setFailure] = useState<{ title: string, detail: string } | null>(null);
    const [updates, setUpdates] = useState<Updates>({});
    const [reload, setReload] = useState(false);
    const [done, setDone] = useState<string | null>(null);

    const changed = store.extensions.filter(e => isPending(e, store));
    const pending = changed.filter(e => !blocked.includes(e.class));
    const changeable = !!superuser.allowed && !busy;

    async function run(what: string, title: string, action: () => Promise<void>) {
        setBusy(what);
        setFailure(null);
        setDone(null);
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
        setDone(_("The extensions were merged"));
    });

    const onCheck = () => run("check", _("The check for updates failed"), async () => {
        const found: Updates = Object.fromEntries(await Promise.all(components.map(async component => {
            try {
                return [component.name, { version: await checkForUpdate(component) }];
            } catch (ex) {
                return [component.name, { error: errorMessage(ex) }];
            }
        })));
        setUpdates(found);
        const failed = Object.entries(found).flatMap(([name, result]) => "error" in result ? [`${name}: ${result.error}`] : []);
        if (failed.length > 0)
            setFailure({ title: _("The check for updates failed"), detail: failed.join("\n") });
    });

    const onUpdate = (component: Component) => run("update-" + component.name, cockpit.format(_("The update of $0 failed"), component.name), async () => {
        const members = store.extensions.filter(e => componentOf(e, components) == component);
        await updateComponent(component, [...new Set(members.map(e => e.class))]);
        setUpdates(others => ({ ...others, [component.name]: { version: null } }));
        if (members.some(e => e.class == "sysext" && e.name == OWN_NAME && e.masks.length == 0))
            setReload(true);
        setDone(cockpit.format(_("$0 was updated"), component.name));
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
            updateText = _("Check failed");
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
                               title={_("The list of extensions could not be refreshed and may be out of date")}>
                            {problem}
                        </Alert>}
                    {superuser.allowed === false &&
                        <Alert isInline variant="info" id="extensions-limited"
                               title={_("Administrative access is needed to change extensions")} />}
                    {failure &&
                        <Alert isInline variant="danger" id="extensions-failure" title={failure.title}
                               actionClose={<AlertActionCloseButton onClose={() => setFailure(null)} />}>
                            <span className="extensions-log">{failure.detail}</span>
                        </Alert>}
                    {done &&
                        <Alert isInline variant="success" id="extensions-done" title={done}
                               actionClose={<AlertActionCloseButton onClose={() => setDone(null)} />}>
                            {_("Services that are already running keep the old files until you restart them.")}
                        </Alert>}
                    {reload &&
                        <Alert isInline variant="success" id="extensions-reload" title={_("This page was updated")}
                               actionLinks={<AlertActionLink onClick={() => window.location.reload()}>{_("Reload")}</AlertActionLink>}>
                            {_("Reload to show the new version.")}
                        </Alert>}
                    {blocked.filter(c => changed.some(e => e.class == c)).map(c => (
                        <Alert key={c} isInline variant="warning" id={`extensions-blocked-${c}`}
                               title={c == "sysext"
                                   ? _("System extensions cannot be merged on this host")
                                   : _("Configuration extensions cannot be merged on this host")}>
                            {cockpit.format(_("$0 is transient, and the kernel does not support another overlay on top of it."), DIRECTORY[c])}
                        </Alert>))}
                    {pending.length > 0 && !busy &&
                        <Alert isInline variant="warning" id="extensions-pending" title={_("Changed extensions are not merged yet")}
                               actionLinks={
                                   <AlertActionLink id="extensions-merge" isDisabled={!changeable} onClick={onMerge}>
                                       {_("Merge now")}
                                   </AlertActionLink>}>
                            {pending.map(e => e.name).join(", ")}
                        </Alert>}
                    <Card id="extensions-list" className="ct-card">
                        <CardHeader actions={{ actions }}>
                            <CardTitle component="h1">{_("Extensions")}</CardTitle>
                        </CardHeader>
                        <CardBody>
                            <ListingTable variant="compact"
                                          aria-label={_("Extensions")}
                                          emptyCaption={_("No extensions are installed")}
                                          columns={[_("Name"), _("Type"), _("Version"), _("State"), _("Updates")]}
                                          rows={rows} />
                            <div id="extensions-add">
                                {_("To add a system extension, replace URL and NAME and run this command on the host. A signed SHA256SUMS file must be next to the image.")}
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
                        ? <EmptyStatePanel title={_("The extensions could not be read")} paragraph={problem} />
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
