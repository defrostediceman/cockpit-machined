/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* How far an update is, whichever tool carries it out */

import React from 'react';
import cockpit from 'cockpit';

import { Progress, ProgressMeasureLocation } from "@patternfly/react-core/dist/esm/components/Progress";
import { Flex } from "@patternfly/react-core/dist/esm/layouts/Flex";

import { type Job } from '../machinedApi/bootc';

const _ = cockpit.gettext;

export const REFRESH_INTERVAL = 30000;
export const JOB_INTERVAL = 1500;

const taskText = (task: string | null): string => ({
    pulling: _("Downloading"),
    importing: _("Importing"),
    staging: _("Preparing for the next restart"),
})[task ?? ""] ?? _("Updating");

export const UpdateProgress = ({ job, id = "system-image-progress", children }: { job: Job, id?: string, children?: React.ReactNode }) => (
    <Flex flexWrap={{ default: "nowrap" }} alignItems={{ default: "alignItemsFlexEnd" }}>
        <Progress id={id} className="system-image-progress" title={taskText(job.task)}
                  value={job.percent ?? 0}
                  measureLocation={job.percent === null ? ProgressMeasureLocation.none : ProgressMeasureLocation.top} />
        {children}
    </Flex>
);
