import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeShellEdit } from "./shell-edits.ts";

test("unnumbered >&word redirects stdout without replacing piped or heredoc stdin", () => {
  for (const [command, expected] of [
    [`printf 'a\\nb\\n' | cat >& out`, { path: "out", added: 2 }],
    [`printf 'a\\nb\\n' | cat >&out`, { path: "out", added: 2 }],
    [String.raw`cat <<'EOF' >& out
first
second
EOF`, { path: "out", added: 2 }],
    [String.raw`cat >& out <<'EOF'
first
second
EOF`, { path: "out", added: 2 }],
    [String.raw`cat <<'EOF' | cat >& out
first
second
EOF`, { path: "out", added: 2 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("short \\u and \\U escapes consume one to four or eight hex digits", () => {
  for (const [command, expected] of [
    [String.raw`printf '%s' $'a\u0a' > out`, { path: "out", added: 1 }],
    [String.raw`echo $'a\u0a' > out`, { path: "out", added: 2 }],
    [String.raw`printf '%s' $'\u41' > out`, { path: "out", added: 1 }],
    [String.raw`printf '%s' $'\U41' > out`, { path: "out", added: 1 }],
    [String.raw`printf '\u0a\n' > out`, { path: "out", added: 2 }],
    [String.raw`echo -e '\u0a' > out`, { path: "out", added: 2 }],
    [String.raw`printf '%b' '\u0a\n' > out`, { path: "out", added: 2 }],
    [String.raw`printf '\U00110000\n' > out`, { path: "out" }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("compound redirections and literal loop iterations retain produced counts", () => {
  for (const [command, expected] of [
    [String.raw`(printf 'a\nb\n') > out`, { path: "out", added: 2 }],
    [String.raw`{ printf 'a\nb\n'; } > out`, { path: "out", added: 2 }],
    [String.raw`{ printf 'a\n'; printf 'b\n'; } > out`, { path: "out", added: 2 }],
    [String.raw`(echo a | cat) > out`, { path: "out", added: 1 }],
    [String.raw`for i in 1 2; do printf 'a\n' >> out; done`, { path: "out", added: 2 }],
    [String.raw`for i in 1 2 3; do printf 'a\nb\n' > out; done`, { path: "out", added: 6 }],
    [String.raw`for i in 1 2; do echo a; done > out`, { path: "out", added: 2 }],
    [String.raw`for i in $LIST; do printf 'a\n' >> out; done`, { path: "out" }],
    [String.raw`while true; do printf 'a\n' >> out; done`, { path: "out" }],
    [String.raw`if true; then { printf 'a\n'; } > out; fi`, { path: "out", added: 1 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("unquoted command substitutions field-split into printf arguments", () => {
  for (const [command, expected] of [
    [String.raw`printf '%s\n' $(echo a b) > out`, { path: "out", added: 2 }],
    [String.raw`printf '%s\n' "$(echo a b)" > out`, { path: "out", added: 1 }],
    ["printf '%s\\n' `echo a b` > out", { path: "out", added: 2 }],
    [String.raw`printf '%s\n' $(echo -n) x > out`, { path: "out", added: 1 }],
    [String.raw`printf '%s\n' "$(echo -n)" x > out`, { path: "out", added: 2 }],
    [String.raw`printf '%s\n' x$(echo ' a b ')y > out`, { path: "out", added: 4 }],
    [String.raw`printf '%s\n' $(echo a)$(echo b) > out`, { path: "out", added: 1 }],
    [String.raw`printf '%s\n' $(printf 'a\nb\n') > out`, { path: "out", added: 2 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("if and case compounds preserve body output and trailing redirects", () => {
  for (const [command, expected] of [
    [String.raw`if true; then printf 'a\n'; fi > out`, { path: "out", added: 1 }],
    [String.raw`case a in a) printf 'a\n';; esac > out`, { path: "out", added: 1 }],
    [String.raw`if true; then if true; then printf 'a\n'; fi; fi > out`, { path: "out", added: 1 }],
    [String.raw`if true; then case a in a) printf 'a\n';; esac; fi > out`, { path: "out", added: 1 }],
    [String.raw`case a in a) if true; then printf 'a\n'; fi;; esac > out`, { path: "out", added: 1 }],
    [String.raw`if true; then printf 'a\n'; fi; case a in a) printf 'b\n' >> out;; esac`, { path: "out", added: 1 }],
    [String.raw`case a in a) printf 'b\n';; esac > out; printf 'c\n' >> out`, { path: "out", added: 2 }],
    [String.raw`if true; then printf 'a\n'; else printf 'b\n'; fi > out`, { path: "out" }],
    [String.raw`case a in a|b) printf 'a\n';; c) printf 'c\n';; esac > out`, { path: "out" }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("loop scaling stops when body control flow can skip iterations", () => {
  for (const [command, expected] of [
    [String.raw`for i in 1 2; do break; printf 'a\n' >> out; done`, { path: "out" }],
    [String.raw`for i in 1 2; do continue; printf 'a\n' >> out; done`, { path: "out" }],
    [String.raw`for i in 1 2; do if true; then break; fi; printf 'a\n' >> out; done`, { path: "out" }],
    [String.raw`for i in 1 2; do exit 0; printf 'a\n' >> out; done > out`, { path: "out" }],
    [String.raw`for i in 1 2; do printf 'a\n' >> out; done`, { path: "out", added: 2 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("unquoted split substitutions with glob metacharacters do not fabricate line counts", () => {
  for (const [command, expected] of [
    [String.raw`printf '%s\n' $(echo '*') > out`, { path: "out" }],
    [String.raw`printf '%s\n' $(echo '?') > out`, { path: "out" }],
    [String.raw`printf '%s\n' $(echo 'a[b]') > out`, { path: "out" }],
    ["printf '%s\\n' `echo a*` > out", { path: "out" }],
    [String.raw`echo $(echo '*') > out`, { path: "out" }],
    [String.raw`printf '%s\n' "$(echo '*')" > out`, { path: "out", added: 1 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});
