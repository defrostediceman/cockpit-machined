/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 */

package main

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	// of what is read into memory from a backup, or from a user
	limit = 1 << 20

	// each disk or directory goes read-only onto its place in the stage, where only restic sees it.
	// The third one is what was opened: the first one can be gone meanwhile, or another one, also a link that a user has put there.
	mountScript = `while [ "$1" != -- ]; do
mount --bind -o ro "$1" "$2" || [ ! -e "$1" ] || exit; [ "$2" -ef "$3" ] || exit 99; shift 3; done; shift; exec "$@" `

	// how the message of restic ends for a file that was deleted meanwhile
	gone = "no such file or directory"
)

var resticCodes = map[int]string{3: "INCOMPLETE", 10: "MISSING", 11: "LOCKED", 12: "PASSWORD", 99: "CHANGED"}

// What restic says at the end of a backup
type summary struct {
	Snapshot  string `json:"snapshot_id"`
	Added     int64  `json:"data_added_packed"`
	Processed int64  `json:"total_bytes_processed"`
}

type message struct {
	Type    string  `json:"message_type"`
	Percent float64 `json:"percent_done"`
	Message string  `json:"message"`
	Error   *struct {
		Message string `json:"message"`
	} `json:"error"`
	summary
}

type snapshot struct {
	ID      string   `json:"id"`
	Time    string   `json:"time"`
	Host    string   `json:"hostname"`
	Tags    []string `json:"tags"`
	Summary struct {
		Processed *int64 `json:"total_bytes_processed"`
	} `json:"summary"`
}

func resticCommand(args ...string) ([]string, error) {
	path, err := exec.LookPath("restic")
	if err != nil {
		return nil, problem{"NO_RESTIC", ""}
	}
	return append([]string{path, "--json", "--retry-lock", "10m"}, args...), nil
}

func resticEnv(c config, secrets string) ([]string, error) {
	env := []string{"HOME=/root"}
	for _, name := range []string{"PATH", "HOME", "TMPDIR", "GOMAXPROCS"} {
		if value, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+value)
		}
	}
	text, err := os.ReadFile(secrets + "/env")
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	for line := range strings.Lines(string(text)) {
		env = append(env, strings.TrimSuffix(line, "\n"))
	}
	return append(env, "RESTIC_REPOSITORY="+c.Repository, "RESTIC_PASSWORD_FILE="+secrets+"/password",
		"RESTIC_CACHE_DIR="+data+"/cache", "RESTIC_PROGRESS_FPS=1"), nil
}

func resticProblem(status int, said string) problem {
	var lines, files []string
	// there are lines of plain text in between
	for line := range strings.Lines(said) {
		var m message
		if json.Unmarshal([]byte(line), &m) != nil {
			continue
		}
		text := m.Message
		if m.Error != nil {
			files = append(files, m.Error.Message)
			text = cmp.Or(text, m.Error.Message)
		}
		if text != "" {
			lines = append(lines, text)
		}
	}
	if len(lines) == 0 {
		lines = strings.Split(strings.TrimSpace(said), "\n")
	}
	if status == 3 {
		// one line for each file, and those that could not be read say more than those that are gone
		lines = files
		unread := slices.DeleteFunc(slices.Clone(files), func(line string) bool { return strings.HasSuffix(line, gone) })
		if len(unread) > 0 {
			lines = unread
		}
	}
	detail := ""
	if len(lines) > 0 {
		detail = lines[len(lines)-1]
	}
	return problem{cmp.Or(resticCodes[status], "RESTIC"), cmp.Or(detail, "restic: "+strconv.Itoa(status))}
}

func restic(ctx context.Context, c config, args ...string) (string, error) {
	return resticWith(ctx, c, data, args...)
}

func resticWith(ctx context.Context, c config, secrets string, args ...string) (string, error) {
	command, err := resticCommand(args...)
	if err != nil {
		return "", err
	}
	cmd := exec.CommandContext(ctx, command[0], command[1:]...)
	if cmd.Env, err = resticEnv(c, secrets); err != nil {
		return "", err
	}
	var said strings.Builder
	cmd.Stderr = &said
	text, err := cmd.Output()
	if err != nil {
		return "", resticProblem(cmd.ProcessState.ExitCode(), cmp.Or(said.String(), err.Error()))
	}
	return string(text), nil
}

func repositoryID(ctx context.Context, c config, secrets string) (string, error) {
	// first: a command that was cut off can leave a lock that keeps out all others
	if _, err := resticWith(ctx, c, secrets, "unlock"); err != nil {
		return "", err
	}
	text, err := resticWith(ctx, c, secrets, "cat", "config")
	if err != nil {
		return "", err
	}
	var repository struct {
		ID string `json:"id"`
	}
	err = json.Unmarshal([]byte(text), &repository)
	return repository.ID, err
}

// Never makes one: a folder whose share is not mounted looks like an empty place
func openRepository(ctx context.Context, c config) error {
	id, err := repositoryID(ctx, c, data)
	if err == nil && id != c.ID {
		err = problem{"OTHER", ""}
	}
	return err
}

func listSnapshots(ctx context.Context, c config, args ...string) ([]snapshot, error) {
	text, err := restic(ctx, c, append([]string{"snapshots"}, args...)...)
	if err != nil {
		return nil, err
	}
	var found []snapshot
	err = json.Unmarshal([]byte(text), &found)
	return found, err
}

// What is called while restic runs.  An error ends it.
type callbacks struct {
	progress func(percent float64) error
	// every second
	watch func() error
	// at once when it fails, before restic has ended
	release func() error
}

// Runs restic, and says what it said at its end, also after an error
func resticWatched(ctx context.Context, cmd *exec.Cmd, on callbacks) (summary, error) {
	var last summary
	said, err := tempFile("")
	if err != nil {
		return last, err
	}
	defer said.Close()
	cmd.Stderr = said
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return last, err
	}
	if err := cmd.Start(); err != nil {
		return last, err
	}
	messages := make(chan message)
	go func() {
		defer close(messages)
		lines := bufio.NewReader(stdout)
		for {
			line, err := lines.ReadBytes('\n')
			var m message
			if json.Unmarshal(line, &m) == nil {
				messages <- m
			}
			if err != nil {
				return
			}
		}
	}()

	percent := -1.0
	second, stopped := time.Tick(time.Second), ctx.Done()
	var end <-chan time.Time
	var failed error
	for more := true; more; {
		var m message
		var err error
		select {
		case m, more = <-messages:
			if m.Type == "summary" {
				last = m.summary
			} else if m.Type == "status" && m.Percent != percent {
				percent = m.Percent
				err = on.progress(percent)
			}
		case <-second:
			if on.watch != nil {
				err = on.watch()
			}
		case <-stopped:
			err = ctx.Err()
		case <-end:
			more = false
		}
		if err != nil && failed == nil {
			failed = err
			if on.release != nil {
				failed = cmp.Or(on.release(), err)
			}
			// it can have made the backup all the same, and then says so.  With a share that does not answer it never ends.
			cmd.Process.Signal(syscall.SIGTERM)
			second, stopped, end = nil, nil, time.After(30*time.Second)
		}
	}
	if failed != nil {
		cmd.Process.Kill()
		cmd.Wait()
		for range messages {
		}
		return last, failed
	}
	if err := cmd.Wait(); err != nil {
		said.Seek(0, io.SeekStart)
		text, _ := io.ReadAll(said)
		return last, resticProblem(cmd.ProcessState.ExitCode(), cmp.Or(string(text), err.Error()))
	}
	return last, nil
}

// A source, its place in the stage, and what the source has to be
type bind struct {
	source, place, opened string
}

type stageBackup struct {
	tag, how, parent string
	binds            []bind
	files            []*os.File
	callbacks
}

// Backs up the stage, with each source on its place there
func (b stageBackup) run(ctx context.Context, c config) (summary, error) {
	args := []string{"backup", "--host", c.Host, "--tag", b.tag, "--tag", b.how, "--group-by", "host,tags"}
	if b.parent != "" {
		args = append(args, "--parent", b.parent)
	}
	command, err := resticCommand(append(args, ".")...)
	if err != nil {
		return summary{}, err
	}
	args = []string{"--mount", "--propagation", "slave", "/bin/sh", "-c", mountScript, "sh"}
	for _, bind := range b.binds {
		args = append(args, bind.source, bind.place, bind.opened)
	}
	cmd := exec.Command("unshare", append(append(args, "--"), command...)...)
	cmd.Dir, cmd.ExtraFiles = stage, b.files
	if cmd.Env, err = resticEnv(c, data); err != nil {
		return summary{}, err
	}
	return resticWatched(ctx, cmd, b.callbacks)
}

// Not for now: a server can refuse to delete, and what stays is kept out of the list of backups
func discardLater(snapshots ...string) error {
	made := slices.DeleteFunc(snapshots, func(id string) bool { return id == "" })
	if len(made) == 0 {
		return nil
	}
	var bad []string
	if _, err := readJSON(discardFile, &bad); err != nil {
		return err
	}
	return writeJSON(discardFile, append(bad, made...))
}
