/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// What a program prints.  What it says about errors goes to the journal, or to the page.
func output(ctx context.Context, name string, args ...string) (string, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stderr = os.Stderr
	text, err := cmd.Output()
	if err != nil {
		return "", fmt.Errorf("%s: %w", strings.Join(append([]string{name}, args...), " "), err)
	}
	return string(text), nil
}

func call(ctx context.Context, name string, args ...string) error {
	_, err := output(ctx, name, args...)
	return err
}

func sleep(ctx context.Context, duration time.Duration) {
	select {
	case <-time.After(duration):
	case <-ctx.Done():
	}
}

// The options of systemctl and systemd-run for a user, or for the system
func managerOf(user string) []string {
	if user == "" {
		return nil
	}
	return []string{"--user", "-M", user + "@"}
}

type account struct {
	name string
	uid  int
	home string
}

// Not all of them are in /etc/passwd, and that is all that the standard library reads.  Without a name when there is none.
func findAccount(ctx context.Context, key string) (account, error) {
	text, err := output(ctx, "getent", "passwd", "--", key)
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 2 {
		return account{}, nil
	}
	if err != nil {
		return account{}, err
	}
	fields := strings.Split(strings.TrimSpace(text), ":")
	if len(fields) < 6 {
		return account{}, fmt.Errorf("getent passwd %s: %s", key, text)
	}
	uid, err := strconv.Atoi(fields[2])
	return account{fields[0], uid, fields[5]}, err
}

// Nothing is root.  Without a name when there is no such user: getent takes a number as an ID.
func findUser(ctx context.Context, name string) (account, error) {
	if name == "" {
		name = "root"
	}
	found, err := findAccount(ctx, name)
	if found.name != name {
		return account{}, err
	}
	return found, err
}

// Of the mount that a path is on
func findMount(ctx context.Context, columns, path string) string {
	text, _ := exec.CommandContext(ctx, "findmnt", "-nvo", columns, "-T", path).Output()
	return strings.TrimSpace(string(text))
}

// On a disk of this host
func isLocal(ctx context.Context, path string) bool {
	mount := findMount(ctx, "SOURCE,FSTYPE", path)
	return strings.HasPrefix(mount, "/dev/") || strings.HasSuffix(mount, " zfs")
}

// In bytes, or nothing when that takes too long
func diskUsage(ctx context.Context, path string) *int64 {
	text, _ := exec.CommandContext(ctx, "du", "-sxB1", "--", path).Output()
	size, _, _ := strings.Cut(string(text), "\t")
	bytes, err := strconv.ParseInt(size, 10, 64)
	if err != nil {
		return nil
	}
	return &bytes
}
