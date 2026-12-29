package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/coder/websocket/wsjson"
)

func TestTransfers(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "work")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	a := adapter{home: dir, uploads: make(map[string]*upload)}
	if !a.overlapsState(dir) || !a.overlapsState(root) || !a.overlapsState(filepath.Dir(dir)) {
		t.Fatal("unsafe state folder")
	}
	for _, name := range []string{"../outside", "/absolute", "D:/relative", "test/.Git/config", "test/../foo", "test\\escape"} {
		if _, err := transferName(name); err == nil {
			t.Errorf("accepted %q", name)
		}
	}
	m := message{control: control{Folder: root, Path: "dir/sub/file", Session: "unit"}, Data: base64.StdEncoding.EncodeToString(make([]byte, chunk))}
	if !a.write(m) {
		t.Fatal("file write")
	}
	if _, err := os.Stat(filepath.Join(root, m.Path)); !os.IsNotExist(err) {
		t.Fatal("partial upload visible")
	}
	m.Offset = chunk
	m.End = true
	m.Data = "SGk="
	if !a.write(m) {
		t.Fatal("upload finish")
	}
	m.Limit = chunk
	data, end, err := readChunk(m)
	if err != nil || !end || string(data) != "Hi" {
		t.Fatal("bad read")
	}
	if os.Symlink(dir, filepath.Join(root, "escape")) == nil {
		m.Path = "escape/other"
		m.Offset = 0
		if a.write(m) {
			t.Fatal("symlink escape")
		}
	}
}

func TestPackagedClient(t *testing.T) {
	client := os.Getenv("KARILAA_TEST_CLIENT")
	if client == "" {
		t.Skip("run after native build")
	}
	home := t.TempDir()
	for _, k := range []string{"HOME", "XDG_CONFIG_HOME", "LOCALAPPDATA", "USERPROFILE"} {
		t.Setenv(k, home)
	}
	folder := filepath.Join(home, "Chat files")
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	const id = "da8486a6-a213-4bd7-a698-69d36b1d0142"
	token := strings.Repeat("x", 43)
	done := make(chan bool, 1)
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/device/pair" {
			var body map[string]string
			if json.NewDecoder(r.Body).Decode(&body) != nil || body["name"] != "Test PC" || body["code"] != "0123456789ABCDEF9876" ||
				r.Header.Get("X-Chat-Request") != "1" || r.Header.Get("X-Client-Protocol") != "1" {
				w.WriteHeader(400)
				return
			}
			json.NewEncoder(w).Encode(map[string]string{"token": token})
			return
		}
		if r.URL.Path != "/api/device/live" || r.Header.Get("Authorization") != "Bearer "+token || r.Header.Get("X-Device-Auto") == "1" {
			w.WriteHeader(401)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close(4001, "revoked")
		for _, mode := range []string{"auto", "full"} {
			err = wsjson.Write(ctx, ws, map[string]string{"id": id, "action": "prepare", "session": id, "mode": mode})
			if err != nil {
				return
			}
			var reply struct {
				ID, Folder string
				OK         bool
			}
			if wsjson.Read(ctx, ws, &reply) != nil || reply.ID != id || reply.OK != (mode == "full") {
				return
			}
			if reply.OK {
				if filepath.Base(reply.Folder) != id {
					return
				}
				err = wsjson.Write(ctx, ws, map[string]string{"id": id, "action": "open", "session": id, "mode": mode, "folder": reply.Folder})
				var opened struct{ OK bool }
				if err != nil || wsjson.Read(ctx, ws, &opened) != nil || !opened.OK {
					return
				}
				if wsjson.Write(ctx, ws, map[string]any{"id": id, "action": "packet", "packet": map[string]any{"method": "initialize", "id": 1, "params": map[string]any{}}}) != nil {
					return
				}
				var response struct{ Packet json.RawMessage }
				if wsjson.Read(ctx, ws, &response) != nil || len(response.Packet) == 0 {
					return
				}
				if wsjson.Write(ctx, ws, map[string]string{"id": id, "action": "close", "session": id}) != nil {
					return
				}
				if wsjson.Read(ctx, ws, &opened) != nil || !opened.OK {
					return
				}
			}
		}
		done <- true
	}))
	defer mock.Close()
	setup := exec.CommandContext(ctx, client, "setup")
	setup.Stdin = strings.NewReader(mock.URL + "\n0123456789ABCDEF9876\nTest PC\n" + folder + "\n")
	setup.Stderr = os.Stderr
	if err := setup.Run(); err != nil {
		t.Fatal("setup", runtime.GOOS, err)
	}
	if err := exec.CommandContext(ctx, client, "status").Run(); err != nil {
		t.Fatal("status", err)
	}
	err := exec.CommandContext(ctx, client, "run", "--disable-auto").Run()
	if status, ok := err.(*exec.ExitError); !ok || status.ExitCode() != expired {
		t.Fatal("expected revocation", err)
	}
	select {
	case <-done:
	default:
		t.Fatal("client failed before revocation")
	}
}

func TestExecutorEnvironment(t *testing.T) {
	t.Setenv("SystemDrive", "C:")
	t.Setenv("SystemRoot", "C:\\Windows")
	t.Setenv("OPENAI_API_KEY", "test-only")
	t.Setenv("CODEX_HOME", "shared-home")
	env := map[string]string{}
	for _, entry := range executorEnvironment("ka-io.exe", "executor-home") {
		key, value, _ := strings.Cut(entry, "=")
		env[key] = value
	}
	if env["SystemDrive"] != "C:" || env["SystemRoot"] != "C:\\Windows" {
		t.Fatal("missing Windows sandbox environment")
	}
	if _, present := env["OPENAI_API_KEY"]; present || env["CODEX_HOME"] != "executor-home" {
		t.Fatal("inherited host credentials or profile")
	}
}
