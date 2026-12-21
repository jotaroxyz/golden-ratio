import assert from "node:assert/strict";
import { test } from "node:test";
import { summarizeShellEdit } from "./shell-edits.ts";

const python = (source: string): string => `python3 - <<'PY'\n${source}\nPY`;
const node = (source: string): string => `node --input-type=module <<'JS'\n${source}\nJS`;

test("multiline Python edits count replacement literals, not the script or rewritten file", () => {
  assert.deepEqual(summarizeShellEdit(python(String.raw`from pathlib import Path
path = Path('src/a.py')
text = path.read_text()
text = text.replace(
    'old\nline\n',
    'new\nfirst\nsecond\n',
)
path.write_text(text, encoding='utf-8')
print('done')`)), { path: "src/a.py", added: 3, removed: 2 });
});

test("Python replacement arguments can be simple variables and triple-quoted literals", () => {
  assert.deepEqual(summarizeShellEdit(python(`from pathlib import Path
path = Path('src/a.py')
old = '''first
second
'''
new = """replacement
"""
text = path.read_text()
text = text.replace(old, new)
path.write_text(text)`)), { path: "src/a.py", added: 1, removed: 2 });
});

test("Python direct writes, byte literals, and open handles expose only known additions", () => {
  for (const [source, expected] of [
    [String.raw`Path('a.txt').write_text('first\nsecond\n')`, { path: "a.txt", added: 2 }],
    [String.raw`pathlib.Path('a.bin').write_bytes(b'first\n')`, { path: "a.bin", added: 1 }],
    [`target = 'a.txt'\npath = Path(target)\npath.write_text("""first\nsecond\n""")`, { path: "a.txt", added: 2 }],
    [String.raw`open('a.txt', 'w').write('first\nsecond')`, { path: "a.txt", added: 2 }],
    [String.raw`with open('a.txt', 'a', encoding='utf-8') as file:
    file.write('first\nsecond\n')`, { path: "a.txt", added: 2 }],
    [String.raw`file = open('a.txt', 'w')
file.write('first\n')
file.write('second')`, { path: "a.txt", added: 2 }],
  ] as const) assert.deepEqual(summarizeShellEdit(python(source)), expected, source);
});

test("literal replacement operations sum once regardless of loops, repetition, or replacement limit", () => {
  assert.deepEqual(summarizeShellEdit(python(String.raw`path = Path('src/a.py')
text = path.read_text()
for item in range(1000):
    text = text.replace('one\ntwo', 'three', 999)
text = text.replace('four', 'five\nsix\n')
path.write_text(text)`)), { path: "src/a.py", added: 3, removed: 3 });
  assert.deepEqual(summarizeShellEdit(node(String.raw`const path = 'src/a.js';
let text = fs.readFileSync(path, 'utf8');
text = text.replaceAll('old', 'new\nline');
fs.writeFileSync(path, text);`)), { path: "src/a.js", added: 2, removed: 1 });
});

test("each known side of a replacement is available independently", () => {
  for (const [source, expected] of [
    [`text = text.replace(old, 'new')\nPath('a').write_text(text)`, { path: "a", added: 1 }],
    [String.raw`text = text.replace('old\nline', make_new())
Path('a').write_text(text)`, { path: "a", removed: 2 }],
    [`text = text.replace('', '')\nPath('a').write_text(text)`, { path: "a", added: 0, removed: 0 }],
    [`text = text.replace('old', '')\nPath('a').write_text(text)`, { path: "a", added: 0, removed: 1 }],
    [`Path('a').write_text(text.replace('old', 'new'))`, { path: "a", added: 1, removed: 1 }],
  ] as const) assert.deepEqual(summarizeShellEdit(python(source)), expected, source);
});

test("empty text, blank lines, and trailing newlines share one line-count convention", () => {
  for (const [content, added] of [
    ["", 0], ["one", 1], ["one\n", 1], ["\n", 1], ["\n\n", 2],
    ["one\n\n", 2], ["one\ntwo", 2], ["one\r\ntwo\r\n", 2],
  ] as const) {
    const literal = JSON.stringify(content);
    assert.deepEqual(summarizeShellEdit(python(`Path('a').write_text(${literal})`)), { path: "a", added });
    assert.deepEqual(summarizeShellEdit(node(`fs.writeFileSync('a', ${literal})`)), { path: "a", added });
  }
});

test("Node sync, async, promise, append, and assigned literal writes are recognized", () => {
  for (const [source, expected] of [
    [String.raw`fs.writeFileSync('a.js', 'first\nsecond\n')`, { path: "a.js", added: 2 }],
    [String.raw`fs.writeFile('a.js', 'first\n', () => {})`, { path: "a.js", added: 1 }],
    [String.raw`await fs.promises.writeFile('a.js', 'first\n')`, { path: "a.js", added: 1 }],
    [`const path = 'a.js'; const text = 'first'; appendFileSync(path, text);`, { path: "a.js", added: 1 }],
    [`fs.appendFile('a.js', 'first', callback); fs.appendFileSync('a.js', 'second');`, { path: "a.js", added: 2 }],
    ["fs.writeFileSync('a.js', `first\nsecond\n`)", { path: "a.js", added: 2 }],
  ] as const) assert.deepEqual(summarizeShellEdit(node(source)), expected, source);
});

test("unknown write expressions keep mutation detection without inventing counts or targets", () => {
  for (const [command, expected] of [
    [python(`Path('a.py').write_text(generate())`), { path: "a.py" }],
    [python(`path = Path('a.py')\npath.write_text(path.read_text())`), { path: "a.py" }],
    [python(`open('a.py', 'w')`), { path: "a.py" }],
    [python(`Path(destination).write_text(generate())`), {}],
    [python(`Path(f'{root}/a.py').write_text(f'{value}')`), {}],
    [python(`open(destination, 'a').write(content)`), {}],
    [python(`path = Path('old.py')\npath = destination\npath.write_text(content)`), {}],
    [python(`text = 'known'\ntext += generate()\nPath('a.py').write_text(text)`), { path: "a.py" }],
    [node(`fs.writeFileSync('a.js', JSON.stringify(data))`), { path: "a.js" }],
    [node("fs.writeFileSync(destination, `${value}`)"), {}],
    [`python -c "Path('$TARGET').write_text('$CONTENT')"`, {}],
    [`python <<PY\nPath('$TARGET').write_text('$CONTENT')\nPY`, {}],
    [`generate > a.txt`, { path: "a.txt" }],
    [`cat source.txt > a.txt`, { path: "a.txt" }],
    [`printf '%s' "$CONTENT" > a.txt`, { path: "a.txt" }],
    [`echo "$CONTENT" > "$TARGET"`, {}],
    [`echo 'known' > "$TARGET"`, { added: 1 }],
    [`printf '%d' 100 > a.txt`, { path: "a.txt" }],
    [`cat <<EOF > a.txt\n$CONTENT\nEOF`, { path: "a.txt" }],
    [`apply_patch < changes.patch`, {}],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("shell literal writes and both heredoc redirect orders count only supplied content", () => {
  for (const [command, expected] of [
    [`cat <<'EOF' > a.txt\nfirst\nsecond\nEOF`, { path: "a.txt", added: 2 }],
    [`cat > 'a file.txt' <<'EOF'\nfirst\n\nEOF`, { path: "a file.txt", added: 2 }],
    [`cat <<EOF >> a.txt\nfirst\nEOF`, { path: "a.txt", added: 1 }],
    [`cat <<'EOF' > a.txt\nEOF`, { path: "a.txt", added: 0 }],
    [`cat <<'EOF' > a.txt\n$CONTENT\n$(generate)\nEOF`, { path: "a.txt", added: 2 }],
    [`cat <<'EOF' > script.py\nPath('other.py').write_text('content')\nEOF`, { path: "script.py", added: 1 }],
    [`echo 'first' > a.txt`, { path: "a.txt", added: 1 }],
    [`echo 'first\nsecond' >> a.txt`, { path: "a.txt", added: 2 }],
    [`echo '' > a.txt`, { path: "a.txt", added: 1 }],
    [`echo -n '' > a.txt`, { path: "a.txt", added: 0 }],
    [String.raw`printf 'first\nsecond\n' > a.txt`, { path: "a.txt", added: 2 }],
    [String.raw`printf '%s\n' 'first' 'second' >> a.txt`, { path: "a.txt", added: 2 }],
    [`printf '%s' '' > a.txt`, { path: "a.txt", added: 0 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("inline scripts support ordinary shell quoting", () => {
  assert.deepEqual(summarizeShellEdit(`python -c "Path('a.py').write_text('first\\nsecond\\n')"`), { path: "a.py", added: 2 });
  assert.deepEqual(summarizeShellEdit(`node -e 'fs.writeFileSync("a.js", "first\\nsecond")'`), { path: "a.js", added: 2 });
  assert.deepEqual(summarizeShellEdit(`/usr/bin/python3 -c "Path('a.py').write_text('first')"`), { path: "a.py", added: 1 });
});

test("in-place sed and perl substitutions count literals once and omit unsupported expressions", () => {
  for (const [command, expected] of [
    [`sed -i 's/old/new/g' a.txt`, { path: "a.txt", added: 1, removed: 1 }],
    [`sed -i '' 's/old/new/g' a.txt`, { path: "a.txt", added: 1, removed: 1 }],
    [`sed -i -e 's/old/new/g' -e 's/first/second/' a.txt`, { path: "a.txt", added: 2, removed: 2 }],
    [`sed -i 's/old/new/; s/first/second/' a.txt`, { path: "a.txt", added: 2, removed: 2 }],
    [`perl -pi -e 's/old/new/g' a.txt`, { path: "a.txt", added: 1, removed: 1 }],
    [`perl -i -pe "s/a/b/" f`, { path: "f", added: 1, removed: 1 }],
    [`perl -pie 's/a/b/' f`, { path: "f", added: 1, removed: 1 }],
    [`perl -i -pes/a/b/ f`, { path: "f", added: 1, removed: 1 }],
    [`perl -i -E 's/a/b/' f`, { path: "f", added: 1, removed: 1 }],
    [`sed -i 's/old.*$/new/g' a.txt`, { path: "a.txt", added: 1 }],
    [`sed -i 'd' a.txt`, { path: "a.txt" }],
    [`perl -pi -e 'transform($_)' a.txt`, { path: "a.txt" }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("fd-prefixed redirects attach to the operator and stderr writes are not stdout edits", () => {
  for (const [command, expected] of [
    [`echo hi 2> f`, undefined],
    [`echo hi 2>> f`, undefined],
    [`echo hi 2>&1`, undefined],
    [`echo hi 1> f`, { path: "f", added: 1 }],
    [`echo hi &> f`, { path: "f", added: 1 }],
    [`echo hi 2> err > out`, { path: "out", added: 1 }],
    [`echo hi 2>&1 > out`, { path: "out", added: 1 }],
  ] as const) assert.deepEqual(summarizeShellEdit(command), expected, command);
});

test("apply_patch counts patch additions and removals without including patch framing", () => {
  assert.deepEqual(summarizeShellEdit(`apply_patch <<'PATCH'
*** Begin Patch
*** Update File: src/a.py
@@
-old
+first
+second
 context
*** End Patch
PATCH`), { path: "src/a.py", added: 2, removed: 1 });
  assert.deepEqual(summarizeShellEdit(`apply_patch <<'PATCH'
*** Begin Patch
*** Add File: new.txt
+first
+
*** End Patch
PATCH`), { path: "new.txt", added: 2 });
  assert.deepEqual(summarizeShellEdit(`apply_patch <<'PATCH'
*** Begin Patch
*** Delete File: old.txt
*** End Patch
PATCH`), { path: "old.txt" });
});

test("multiple mutations sum available counts and retain only an unambiguous target", () => {
  assert.deepEqual(summarizeShellEdit(`echo first > a.txt; printf 'second' >> a.txt`), { path: "a.txt", added: 2 });
  assert.deepEqual(summarizeShellEdit(`echo first > a.txt; generate >> a.txt`), { path: "a.txt", added: 1 });
  assert.deepEqual(summarizeShellEdit(`echo first > a.txt; echo second > b.txt`), { added: 2 });
  assert.deepEqual(summarizeShellEdit(python(`Path('a').write_text('first')\nPath('b').write_text('second')`)), { added: 2 });
  assert.deepEqual(summarizeShellEdit(python(`Path('a').write_text('first')\nPath(destination).write_text(content)`)), { added: 1 });
});

test("read-only commands, replacement previews, comments, and embedded mutation text stay unchanged", () => {
  for (const command of [
    "", "rg -n 'replace' src", "git diff --stat", "npm run build", "cat a.txt",
    "rg pattern src 2>/dev/null", "sed 's/old/new/g' a.txt", "perl -pe 's/old/new/g' a.txt",
    `echo "Path('a').write_text('content')"`,
    `python -c "print('old'.replace('old', 'new'))"`,
    python(`path = Path('a.py')\ntext = path.read_text()\nprint(text.replace('old', 'new'))`),
    python(`with open('a.py', 'r') as file:\n    print(file.read().replace('old', 'new'))`),
    python(`print("Path('a.py').write_text('content')")\n# Path('a.py').write_text('content')`),
    python(`import sys\nsys.stdout.write('preview')`),
    node(`console.log(fs.readFileSync('a.js', 'utf8').replace('old', 'new'))`),
    node(`console.log("fs.writeFileSync('a.js', 'content')"); // fs.writeFileSync('a.js', 'content')`),
    `cat <<'PY'\nPath('a.py').write_text('content')\nPY`,
    `python -c "$SCRIPT"`,
  ]) assert.equal(summarizeShellEdit(command), undefined, command);
});

test("replacement dataflow, sed option operands, regex literals, escaped paths, and background heredocs stay accurate", () => {
  assert.deepEqual(summarizeShellEdit(python(`path = Path('a.py')
text = path.read_text()
preview = text.replace('old', 'new')
path.write_text(text)`)), { path: "a.py" });
  assert.deepEqual(summarizeShellEdit(node(`let text = fs.readFileSync('a.js', 'utf8');
const preview = text.replace(/["'()]/g, 'x');
fs.writeFileSync('a.js', text);`)), { path: "a.js" });
  assert.deepEqual(summarizeShellEdit(node(`let text = fs.readFileSync('a.js', 'utf8');
text = text.replace(/["'()]/g, 'x');
fs.writeFileSync('a.js', text);`)), { path: "a.js", added: 1 });
  assert.deepEqual(summarizeShellEdit(`sed -i -f edits.sed a.txt`), { path: "a.txt" });
  assert.deepEqual(summarizeShellEdit(`sed -i --line-length 80 's/a/b/' a.txt`), { path: "a.txt", added: 1, removed: 1 });
  assert.deepEqual(summarizeShellEdit(`sed -i --expression='s/a/b/' -- a.txt`), { path: "a.txt", added: 1, removed: 1 });
  assert.deepEqual(summarizeShellEdit(String.raw`echo hi > a\ b.txt`), { path: "a b.txt", added: 1 });
  assert.deepEqual(summarizeShellEdit(String.raw`cat <<'EOF' > a\ b.txt
line
EOF`), { path: "a b.txt", added: 1 });
  assert.deepEqual(summarizeShellEdit(`cat <<'EOF' > a.txt &
first
second
EOF`), { path: "a.txt", added: 2 });
  assert.deepEqual(summarizeShellEdit(`cat <<'EOF' > script.sh &
echo fake > b.txt
EOF`), { path: "script.sh", added: 1 });
});
