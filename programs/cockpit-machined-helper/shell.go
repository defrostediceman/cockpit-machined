/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
	"unsafe"
)

// A shell in the container of a leader, for root: "shell PID UNIT WORDS".
//
// It ends up with what the leader has and no more: its namespaces, its control group, with the limits and the device
// policy of the unit, its capabilities, its "no new privileges" and its system call filters.  The filters are read from
// the leader as root can, with ptrace, which stops it for that moment.  They are put on last, as they are for the
// container's programs and need not let this one do its part.  A shell that may not have filters of its own without "no
// new privileges" gets that as well, which is more than the leader has and not less.
//
// Up to the point where the namespaces are entered, nothing of the container is run, loaded or put into the environment
// of this program, and what enters them opens no file: see confine.go.  All of this is in place before the first process
// gets into the PID namespace, where the container can get at it.
//
// machined knows the leader before systemd-nspawn is done with it: it waits for the leader to become the first program
// of the container.  A shell that is asked for right at the start would have all that root has.
//
// The environment of the leader is only taken when the leader is root in the container.  Another user could set up what
// a shell of root runs first.
//
// What it says when it refuses comes in the language of the user: WORDS are the translations of its messages, see
// shellMessages() in containers.ts.
func shell(args []string) int {
	if len(args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: cockpit-machined-helper shell PID UNIT WORDS")
		return 1
	}
	status, err := enter(args[0], args[1])
	if err == nil {
		return status
	}
	var words map[string]string
	json.Unmarshal([]byte(args[2]), &words)
	reason := err.Error()
	var refused refusal
	if errors.As(err, &refused) {
		reason = refused.in(words)
	}
	fmt.Fprint(os.Stderr, refusal{"No shell: $0", reason}.in(words)+"\r\n")
	return 1
}

// A message of shellMessages(), and what is in the place of $0, $1, ...
type refusal []string

func (r refusal) Error() string {
	return r.in(nil)
}

func (r refusal) in(words map[string]string) string {
	text := r[0]
	if words[text] != "" {
		text = words[text]
	}
	var values []string
	for i, value := range r[1:] {
		values = append(values, fmt.Sprintf("$%d", i), value)
	}
	return strings.NewReplacer(values...).Replace(text)
}

func enter(id, unit string) (int, error) {
	pid, err := strconv.ParseInt(id, 10, 32)
	if err != nil {
		return 0, err
	}
	// the same process until everything about it is read and opened
	process, err := os.FindProcess(int(pid))
	if err != nil {
		return 0, err
	}
	alive := func() error { return process.Signal(syscall.Signal(0)) }
	if err := alive(); err != nil {
		return 0, err
	}
	l := leader{int(pid), "/proc/" + id + "/"}

	// a container, and not a process of the host
	if contained, err := l.elsewhere("mnt"); err != nil {
		return 0, err
	} else if !contained {
		return 0, refusal{"process $0 is not in a container", id}
	}

	// The leader starts out as a copy of the program that runs the container.  It gives up what the container shall not
	// have, and only then becomes the first program of the container.  Until then it is not to be copied.
	for attempt := 1; ; attempt++ {
		if started, err := l.hasStarted(); err != nil {
			return 0, err
		} else if started {
			break
		}
		if attempt == 100 {
			return 0, refusal{"the container is still starting"}
		}
		time.Sleep(100 * time.Millisecond)
		if err := alive(); err != nil {
			return 0, err
		}
	}

	var c confinement
	if err := c.openNamespaces(l); err != nil {
		return 0, err
	}
	group, err := l.cgroup()
	if err != nil {
		return 0, err
	}
	if unit != "" && !strings.Contains(group+"/", "/"+unit+"/") {
		return 0, refusal{"process $0 is not in $1", id, unit}
	}
	if err := c.copyRights(l); err != nil {
		return 0, err
	}
	if err := c.findShells(l); err != nil {
		return 0, err
	}
	// Go has raised its own soft limit, which programs that use select() cannot do with
	if _, _, errno := syscall.RawSyscall6(syscall.SYS_PRLIMIT64, uintptr(os.Getppid()), syscall.RLIMIT_NOFILE, 0, uintptr(unsafe.Pointer(&c.files)), 0, 0); errno != 0 {
		return 0, os.NewSyscallError("prlimit", errno)
	}

	if err := l.join(); err != nil {
		return 0, err
	}
	if err := alive(); err != nil {
		return 0, err
	}
	return c.run()
}
