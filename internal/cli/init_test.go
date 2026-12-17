package cli

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestGuidedInit(t *testing.T) {
	root, bin := t.TempDir(), t.TempDir()
	t.Setenv("PATH", bin)
	t.Setenv("HOME", t.TempDir())
	for _, name := range []string{"pi", "omp", "codex", "opencode"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\nexit 1\n"), 0700); err != nil {
			t.Fatal(err)
		}
	}
	ignore := filepath.Join(root, ".gitignore")
	if err := os.WriteFile(ignore, []byte("build/"), 0644); err != nil {
		t.Fatal(err)
	}
	text := mustInvoke(t, root, "", "init")
	if strings.Contains(text, "\x1b") {
		t.Fatal("redirected init output contains ANSI escapes")
	}
	for _, want := range []string{"pi, omp, codex, opencode", "Warning: Recordings are not redacted and may contain secrets.", "Next steps", "/hooks", "atel sessions"} {
		if !strings.Contains(text, want) {
			t.Fatalf("missing %q: %s", want, text)
		}
	}
	var result struct {
		ID     string
		Agents []string `json:"configured_agents"`
	}
	out := mustInvoke(t, root, "", "--json", "init")
	if err := json.Unmarshal([]byte(out), &result); err != nil || result.ID == "" || len(result.Agents) != 4 {
		t.Fatal(out, err)
	}
	if b, err := os.ReadFile(ignore); err != nil || string(b) != "build/\n.atel/\n" {
		t.Fatal(string(b), err)
	}
	for _, path := range []string{".pi/extensions/atel.ts", ".omp/extensions/atel.ts", ".codex/hooks.json", ".opencode/plugins/atel.ts", ".agents/skills/atel/SKILL.md"} {
		if _, err := os.Stat(filepath.Join(root, path)); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInitStorageOnlyAndSkillConflict(t *testing.T) {
	root := t.TempDir()
	t.Setenv("PATH", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	mustInvoke(t, root, "", "init", "--storage-only")
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 1 || entries[0].Name() != ".atel" {
		t.Fatal(entries, err)
	}
	if out := mustInvoke(t, root, "", "init"); !strings.Contains(out, "No supported agents") {
		t.Fatal(out)
	}
	path := filepath.Join(root, ".agents/skills/atel/SKILL.md")
	if err := os.WriteFile(path, []byte("custom"), 0600); err != nil {
		t.Fatal(err)
	}
	if code, _, _ := invoke(t, root, "", "init"); code == 0 {
		t.Fatal("expected conflict")
	}
	if b, err := os.ReadFile(path); err != nil || string(b) != "custom" {
		t.Fatal(string(b), err)
	}
}

func TestInitDetectsOpenCodeFallback(t *testing.T) {
	for _, executable := range []bool{true, false} {
		name := "non-executable"
		if executable {
			name = "executable"
		}
		t.Run(name, func(t *testing.T) {
			root, home := t.TempDir(), t.TempDir()
			t.Setenv("PATH", t.TempDir())
			t.Setenv("HOME", home)
			path := filepath.Join(home, ".opencode", "bin", "opencode")
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			mode := os.FileMode(0600)
			if executable {
				mode = 0700
			}
			if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 1\n"), mode); err != nil {
				t.Fatal(err)
			}
			text := mustInvoke(t, root, "", "init")
			plugin := filepath.Join(root, ".opencode", "plugins", "atel.ts")
			if executable {
				if !strings.Contains(text, "opencode") {
					t.Fatalf("fallback not reported: %s", text)
				}
				data, err := os.ReadFile(plugin)
				if err != nil || !strings.HasPrefix(string(data), "// atel-adapter=1\n") {
					t.Fatalf("fallback plugin missing: %v", err)
				}
				return
			}
			if !strings.Contains(text, "No supported agents") {
				t.Fatalf("non-executable fallback detected: %s", text)
			}
			if _, err := os.Stat(filepath.Dir(plugin)); !os.IsNotExist(err) {
				t.Fatalf("configured from non-executable fallback: %v", err)
			}
		})
	}
}
