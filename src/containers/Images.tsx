/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* The "Images" card of cockpit-podman, for the images of systemd-machined */

import React, { useState } from 'react';
import cockpit from 'cockpit';

import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { Card, CardBody, CardFooter, CardHeader, CardTitle } from "@patternfly/react-core/dist/esm/components/Card";
import { Content, ContentVariants } from "@patternfly/react-core/dist/esm/components/Content";
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from "@patternfly/react-core/dist/esm/components/DescriptionList";
import { DropdownItem } from "@patternfly/react-core/dist/esm/components/Dropdown";
import { ExpandableSection } from "@patternfly/react-core/dist/esm/components/ExpandableSection";
import { List, ListItem } from "@patternfly/react-core/dist/esm/components/List";
import { Flex, FlexItem } from "@patternfly/react-core/dist/esm/layouts/Flex";
import { Stack } from "@patternfly/react-core/dist/esm/layouts/Stack";
import { cellWidth, SortByDirection } from '@patternfly/react-table';

import { ListingPanel } from 'cockpit-components-listing-panel.jsx';
import { ListingTable, type ListingTableRowProps } from "cockpit-components-table.jsx";
import { useDialogs } from 'dialogs.jsx';
import { distanceToNow } from 'timeformat';
import { superuser } from "superuser.js";

import type { Machine } from '../types';
import { appState } from '../state';
import { rephraseUI } from '../helpers';
import { quoteWords } from '../machinedApi/containers';
import { ActionsMenu } from '../shared/menu.jsx';
import { containerState } from './state';
import { ImageDeleteModal, ImagePullModal, PruneUnusedImagesModal } from './dialogs';
import { ImageRunModal } from './ImageRunModal';
import { Owner, sortRows } from './util';

const _ = cockpit.gettext;

const ImageDetails = ({ image }: { image: Machine }) => {
    const defaults = containerState.store.imageDefaults[image.name];
    const usedBy = containerState.usedBy(image);

    return (
        <DescriptionList className='image-details' isAutoFit>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Type")}</DescriptionListTerm>
                <DescriptionListDescription>
                    {image.image?.type == "mstack" ? _("Layers") : rephraseUI("imageTypes", image.image?.type ?? "")}
                </DescriptionListDescription>
            </DescriptionListGroup>
            {image.image?.fsPath &&
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Path")}</DescriptionListTerm>
                    <DescriptionListDescription>{image.image.fsPath}</DescriptionListDescription>
                </DescriptionListGroup>}
            {containerState.store.sources[image.name] && image.connectionName == "system" &&
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Source")}</DescriptionListTerm>
                    <DescriptionListDescription className="image-source">
                        {containerState.store.sources[image.name].source}
                    </DescriptionListDescription>
                </DescriptionListGroup>}
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Command")}</DescriptionListTerm>
                <DescriptionListDescription>
                    {defaults?.command.length ? quoteWords(defaults.command) : _("Boots its operating system")}
                </DescriptionListDescription>
            </DescriptionListGroup>
            {usedBy.length > 0 &&
                <DescriptionListGroup>
                    <DescriptionListTerm>{_("Used by")}</DescriptionListTerm>
                    <DescriptionListDescription>
                        <List isPlain>
                            {usedBy.map(c => <ListItem key={c.name}>{c.name}</ListItem>)}
                        </List>
                    </DescriptionListDescription>
                </DescriptionListGroup>}
        </DescriptionList>
    );
};

const ImageActions = ({ image }: { image: Machine }) => {
    const Dialogs = useDialogs();
    const system = image.connectionName == "system";
    const runImage = () => Dialogs.show(<ImageRunModal image={image} />);
    const origin = system ? containerState.store.sources[image.name] : undefined;
    // being deleted
    const busy = appState.isOperationInProgress(image);

    const dropdownActions = [
        ...(system
            ? [
                <DropdownItem key="create-menu" component="button" className="show-only-when-narrow" onClick={runImage}>
                    {_("Create container")}
                </DropdownItem>
            ]
            : []),
        ...(origin
            ? [
                <DropdownItem key="pull" component="button"
                              isDisabled={containerState.isDownloading(image.name)}
                              onClick={() => containerState.pull(origin.source, image.name, origin.verify, true)}>
                    {_("Download again")}
                </DropdownItem>
            ]
            : []),
        <DropdownItem key="delete" component="button" className="pf-m-danger btn-delete"
                      isDisabled={system && containerState.isDownloading(image.name)}
                      onClick={() => Dialogs.show(<ImageDeleteModal image={image} />)}>
            {_("Delete")}
        </DropdownItem>
    ];

    return (
        <>
            {system &&
                <Button className="ct-container-create show-only-when-wide"
                        variant='secondary'
                        size="sm"
                        isDisabled={!superuser.allowed || busy}
                        isLoading={busy}
                        onClick={ev => { ev.stopPropagation(); runImage() }}>
                    {_("Create container")}
                </Button>}
            <ActionsMenu id={`image-menu-${image.connectionName}-${image.name}`}
                         label={cockpit.format(_("Actions of $0"), image.name)}
                         isDisabled={busy || (system && !superuser.allowed)}>
                {dropdownActions}
            </ActionsMenu>
        </>
    );
};

export const Images = ({ images, textFilter, unread }: { images: Machine[], textFilter: string, unread: boolean }) => {
    const Dialogs = useDialogs();
    const [isExpanded, setIsExpanded] = useState(false);

    const filtered = images.filter(i => i.name.toLowerCase().includes(textFilter.toLowerCase()));
    const unused = images.filter(i => containerState.prunable(i));
    const pullable = images.filter(i => i.connectionName == "system" && containerState.store.sources[i.name] &&
                                        !containerState.isDownloading(i.name));
    const size = (list: Machine[]) => list.reduce((sum, i) => sum + (containerState.imageSize(i) ?? 0), 0);

    const rows: ListingTableRowProps[] = filtered.map(image => {
        const usedBy = containerState.usedBy(image).length;
        const created = image.image?.created ?? 0;
        const usage = containerState.imageSize(image);
        return {
            columns: [
                { title: image.name, header: true, props: { modifier: "breakWord" } },
                { title: <Owner machine={image} />, props: { modifier: "nowrap" }, sortKey: image.connectionName },
                { title: created ? distanceToNow(created / 1000) : "", props: { className: "image-created" }, sortKey: String(created) },
                { title: usage !== null ? cockpit.format_bytes(usage) : "", props: { modifier: "nowrap" }, sortKey: String(usage ?? -1) },
                {
                    title: (
                        <span className={usedBy == 0 ? "ct-grey-text" : ""}>
                            {usedBy > 0
                                ? cockpit.format(cockpit.ngettext("$0 container", "$0 containers", usedBy), usedBy)
                                : containerState.prunable(image) ? _("Unused") : _("Not downloaded here")}
                        </span>
                    ),
                    props: { modifier: "nowrap" },
                    sortKey: String(usedBy),
                },
                { title: <ImageActions image={image} />, props: { className: 'pf-v6-c-table__action content-action' } },
            ],
            expandedContent: <ListingPanel tabRenderers={[{ name: _("Details"), renderer: ImageDetails, data: { image } }]} />,
            props: {
                key: image.connectionName + ":" + image.name,
                ...({ "data-row-id": image.connectionName + ":" + image.name, "data-row-name": image.name } as object),
            },
        };
    });

    const columnTitles = [
        { title: _("Image"), sortable: true, transforms: [cellWidth(20)] },
        { title: _("Owner"), sortable: true },
        { title: _("Created"), sortable: true },
        { title: _("Disk space"), sortable: true },
        { title: _("Used by"), sortable: true },
        { title: "", props: { screenReaderText: _("Actions") } },
    ];

    let emptyCaption = _("No images");
    if (!containerState.loaded)
        emptyCaption = _("Loading...");
    else if (textFilter.length > 0)
        emptyCaption = _("No images match the filter");
    else if (unread)
        emptyCaption = _("System images are not shown");

    const cardBody = (
        <ListingTable aria-label={_("Images")}
                      variant='compact'
                      emptyCaption={emptyCaption}
                      columns={columnTitles}
                      rows={rows}
                      sortMethod={(r, direction, idx) => sortRows(r, direction, idx, [2, 3, 4])}
                      sortBy={{ index: 0, direction: SortByDirection.asc }} />
    );

    const stats = (images.length > 0 || !unread) && (
        <>
            <div>
                {cockpit.format(cockpit.ngettext("$0 image total, $1", "$0 images total, $1", images.length),
                                images.length, cockpit.format_bytes(size(images)))}
            </div>
            {unused.length > 0 &&
                <div>
                    {cockpit.format(cockpit.ngettext("$0 unused image, $1", "$0 unused images, $1", unused.length),
                                    unused.length, cockpit.format_bytes(size(unused)))}
                </div>}
        </>
    );

    return (
        <Card id="containers-images" key="images" className="containers-images">
            <CardHeader>
                <Flex flexWrap={{ default: 'nowrap' }} className="pf-v6-u-w-100">
                    <FlexItem grow={{ default: 'grow' }}>
                        <Flex>
                            <CardTitle>
                                <Content component={ContentVariants.h1} className="containers-images-title">{_("Images")}</Content>
                            </CardTitle>
                            <Flex style={{ rowGap: "var(--pf-t--global--spacer--xs)" }}>{stats}</Flex>
                        </Flex>
                    </FlexItem>
                    <FlexItem>
                        <ActionsMenu id="image-actions-dropdown" label={_("Image actions")} isDisabled={!superuser.allowed}>
                            <DropdownItem id="image-actions-download" component="button"
                                          onClick={() => Dialogs.show(<ImagePullModal />)}>
                                {_("Download image")}
                            </DropdownItem>
                            <DropdownItem id="image-actions-pull-all" component="button"
                                          isDisabled={pullable.length == 0}
                                          onClick={() => pullable.forEach(i => {
                                              const origin = containerState.store.sources[i.name];
                                              containerState.pull(origin.source, i.name, origin.verify, true);
                                          })}>
                                {_("Download all images again")}
                            </DropdownItem>
                            <DropdownItem id="prune-unused-images-button" component="button"
                                          className="pf-m-danger btn-delete"
                                          isDisabled={unused.length == 0}
                                          onClick={() => Dialogs.show(<PruneUnusedImagesModal images={unused} />)}>
                                {_("Delete unused images")}
                            </DropdownItem>
                        </ActionsMenu>
                    </FlexItem>
                </Flex>
            </CardHeader>
            <CardBody>
                {images.length > 0
                    ? <ExpandableSection toggleText={isExpanded ? _("Hide images") : _("Show images")}
                                         onToggle={() => setIsExpanded(!isExpanded)}
                                         isExpanded={isExpanded}>
                        {cardBody}
                    </ExpandableSection>
                    : cardBody}
            </CardBody>
            {containerState.downloads.length > 0 &&
                <CardFooter>
                    <Stack hasGutter>
                        {containerState.downloads.map(download => (
                            <Flex key={download.name} className='download-in-progress'
                                  alignItems={{ default: 'alignItemsCenter' }} flexWrap={{ default: 'nowrap' }}>
                                <FlexItem>
                                    {cockpit.format(download.progress ? _("Downloading $0") : _("Waiting to download $0"), download.name)}
                                </FlexItem>
                                <FlexItem grow={{ default: 'grow' }} className="download-progress ct-grey-text">
                                    {download.progress}
                                </FlexItem>
                                <FlexItem>
                                    <Button variant="link" isInline className="download-cancel"
                                            isDisabled={download.cancelled}
                                            onClick={() => containerState.cancel(download)}>
                                        {_("Cancel")}
                                    </Button>
                                </FlexItem>
                            </Flex>
                        ))}
                    </Stack>
                </CardFooter>}
        </Card>
    );
};
