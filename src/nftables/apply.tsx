/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

/* What the dialogs that change the firewall share */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import cockpit from 'cockpit';

import { Alert, AlertActionLink } from "@patternfly/react-core/dist/esm/components/Alert";
import { Button } from "@patternfly/react-core/dist/esm/components/Button";
import { CodeBlock, CodeBlockCode } from "@patternfly/react-core/dist/esm/components/CodeBlock";
import { FormGroup } from "@patternfly/react-core/dist/esm/components/Form";
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal';
import { Radio } from "@patternfly/react-core/dist/esm/components/Radio";

import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { ModalError } from 'cockpit-components-inline-notification.jsx';
import { useDialogs } from 'dialogs.jsx';

import type { Persistence } from '../shared/rollback';
import { errorMessage } from '../shared/util';
import { type FirewallState, LockoutError, PERMANENT_FILE, TRANSIENT_FILE, applyFirewall, probeUrl } from './engine';
import type { Ruleset } from './rules';

const _ = cockpit.gettext;

/* What the undo does for a change of the firewall.  The connection that this
 * page has stays open whatever the rules say, so only a new one can tell.
 */
export const undoText = () => probeUrl()
    ? _("After the change, this page makes a new connection to the host. If that does not get through, the change is undone after 30 seconds.")
    : _("The undo cannot check this change: this page does not reach the host directly, and its existing connection stays open regardless of the rules.");

/* Makes a change of the firewall for a dialog.  While the change is on its
 * way, the dialog cannot be closed and does not start another.  When the
 * check of how this page is reached has something against the change, the
 * dialog can ask for it anyway.
 */
export function useApply(state: FirewallState, onDone: () => void) {
    const Dialogs = useDialogs();
    const [inProgress, setInProgress] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [refusal, setRefusal] = useState<string | null>(null);
    // this counts at once, where the state only follows with the next rendering
    const running = useRef(false);

    async function run(ruleset: Ruleset, persistence: Persistence, force = false) {
        if (running.current)
            return;
        running.current = true;
        setInProgress(true);
        setError(null);
        setRefusal(null);
        try {
            await applyFirewall(ruleset, persistence, { from: state, force });
            onDone();
            Dialogs.close();
        } catch (ex) {
            if (ex instanceof LockoutError)
                setRefusal(ex.message);
            else
                setError(errorMessage(ex));
            setInProgress(false);
        } finally {
            running.current = false;
        }
    }

    const close = () => {
        if (!running.current)
            Dialogs.close();
    };
    const forget = useCallback(() => setRefusal(null), []);

    return { inProgress, error, refusal, run, close, forget };
}

export const Problems = ({ id, apply, onAnyway }: { id: string, apply: ReturnType<typeof useApply>, onAnyway: () => void }) => (
    <>
        {apply.error && <ModalError dialogError={_("The change could not be made")} dialogErrorDetail={apply.error} />}
        {apply.refusal &&
            <Alert variant="warning" isInline title={_("The change was not applied")}
                   actionLinks={<AlertActionLink id={id + "-anyway"} onClick={onAnyway}>{_("Apply anyway")}</AlertActionLink>}>
                <p>{apply.refusal}</p>
            </Alert>}
    </>
);

/* Where a change of the firewall goes: for good, or until the next boot.  The
 * group that the dialogs for the network have promises their undo, which
 * is not the one that a firewall gets.
 */
export const KeepGroup = ({ id, value, onChange }: { id: string, value: Persistence, onChange: (p: Persistence) => void }) => (
    <FormGroup label={_("Keep")} isInline hasNoPaddingTop fieldId={id + "-permanent"}>
        <Radio id={id + "-permanent"} name={id} label={_("Permanently")}
               isChecked={value == "permanent"} onChange={() => onChange("permanent")} />
        <Radio id={id + "-transient"} name={id} label={_("Until the next boot")}
               isChecked={value == "transient"} onChange={() => onChange("transient")} />
        <FormHelper helperText={cockpit.format(_("Written to $0."), value == "permanent" ? PERMANENT_FILE : TRANSIENT_FILE) + " " + undoText()} />
    </FormGroup>
);

export const NftText = ({ id, text }: { id?: string, text: string }) =>
    <CodeBlock className="firewall-nft"><CodeBlockCode {...(id ? { id } : {})}>{text}</CodeBlockCode></CodeBlock>;

/* A change that needs no more than a yes.  With `atOnce` not even that: the
 * dialog only shows that it is on its way, and what came in between. */
export const ChangeDialog = ({
    id, state, title, label, next, children, danger, keep, atOnce, onDone
}: {
    id: string,
    state: FirewallState,
    title: string,
    label: string,
    next: Ruleset,
    children?: React.ReactNode,
    danger?: boolean,
    keep?: boolean,
    atOnce?: boolean,
    onDone: () => void
}) => {
    const apply = useApply(state, onDone);
    const [persistence, setPersistence] = useState<Persistence>(state.persistence ?? "permanent");
    const started = useRef(false);
    const onApply = (force = false) => { apply.run(next, persistence, force) };

    useEffect(() => {
        if (atOnce && !started.current) {
            started.current = true;
            onApply();
        }
    });

    return (
        <Modal id={id} isOpen position="top" variant={children ? "medium" : "small"} onClose={apply.close}>
            <ModalHeader title={title} {...(danger ? { titleIconVariant: "warning" as const } : {})} />
            <ModalBody>
                <Problems id={id} apply={apply} onAnyway={() => onApply(true)} />
                {children}
                {keep ? <KeepGroup id={id + "-keep"} value={persistence} onChange={setPersistence} /> : <p>{undoText()}</p>}
            </ModalBody>
            <ModalFooter>
                <Button variant={danger ? "danger" : "primary"} id={id + "-apply"} isDisabled={apply.inProgress} isLoading={apply.inProgress}
                        onClick={() => onApply()}>
                    {label}
                </Button>
                <Button variant="link" isDisabled={apply.inProgress} onClick={apply.close}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
