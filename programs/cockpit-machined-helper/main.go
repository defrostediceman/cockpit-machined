/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

// What the pages of cockpit-machined and its units run on the host, as root.  The first argument says what to do:
// "backup" makes and restores backups with restic, grows disks and takes snapshots of a VM that runs, and "notify" tells
// the administrator when a backup or a system update has failed.  See docs/backups.md.  What these print is JSON, and a
// problem is a code that the page has a sentence for.  "shell" is a shell in a container, and "network" gets one an address.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"
)

type problem struct {
	Code   string `json:"code"`
	Detail string `json:"detail"`
}

func (p problem) Error() string {
	return p.Code + ": " + p.Detail
}

func isProblem(err error) bool {
	return errors.As(err, new(problem))
}

// The code of any other error is ERROR
func problemOf(err error) problem {
	var p problem
	if errors.As(err, &p) {
		return p
	}
	return problem{"ERROR", err.Error()}
}

// Exit statuses, which vmstorage.ts has sentences for
var statuses = map[string]int{"OTHER_IMAGE": 91, "NOT_ATTACHED": 92, "LOCAL_SPACE": 94, "NOT_LARGER": 95, "BUSY": 98, "RESTART_NEEDED": 99, "CHANGED": 100}

type command struct {
	// arguments, at least and at most
	least, most int
	run         func(ctx context.Context, args []string) (any, error)
}

// The result of a command that prints nothing
type exitStatus int

const many = 1 << 16

func execute(ctx context.Context, program string, commands map[string]command, args []string, log io.Writer) int {
	var chosen command
	if len(args) > 0 {
		chosen = commands[args[0]]
	}
	if chosen.run == nil {
		names := strings.Join(slices.Sorted(maps.Keys(commands)), "|")
		fmt.Fprintf(os.Stderr, "usage: cockpit-machined-helper %s %s\n", program, names)
		return 1
	}
	args = args[1:]
	var result any
	err := error(problem{"ERROR", "wrong number of arguments"})
	if chosen.least <= len(args) && len(args) <= chosen.most {
		result, err = chosen.run(ctx, args)
	}
	if err != nil {
		if ctx.Err() != nil {
			return 1
		}
		p := problemOf(err)
		printJSON(p)
		fmt.Fprintln(log, p.Detail)
		return max(statuses[p.Code], 1)
	}
	if status, ok := result.(exitStatus); ok {
		return int(status)
	}
	printJSON(result)
	return 0
}

func printJSON(value any) {
	if err := json.NewEncoder(os.Stdout).Encode(value); err != nil {
		fmt.Fprintln(os.Stderr, err)
	}
}

func main() {
	args := os.Args[1:]
	if root != "" {
		args = args[2:]
	}
	program := ""
	if len(args) > 0 {
		program, args = args[0], args[1:]
	}
	if program == "shell" {
		os.Exit(shell(args))
	}

	// a signal makes what it waits for fail, and then all is undone as after an error
	ctx, _ := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGHUP, syscall.SIGINT)
	// or a message that nobody reads any more would end it at once
	signal.Notify(make(chan os.Signal, 1), syscall.SIGPIPE)

	switch program {
	case "backup":
		syscall.Umask(0o077)
		os.Exit(execute(ctx, program, backupCommands, args, os.Stderr))
	case "notify":
		os.Exit(execute(ctx, program, notifyCommands, args, io.Discard))
	case "network":
		os.Exit(execute(ctx, program, map[string]command{"run": {1, 1, network}}, args, os.Stderr))
	default:
		fmt.Fprintln(os.Stderr, "usage: cockpit-machined-helper backup|notify|network COMMAND, or shell PID UNIT WORDS")
		os.Exit(1)
	}
}
