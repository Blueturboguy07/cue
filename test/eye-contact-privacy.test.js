'use strict';
// EC-10 with its one exception for EC-41: the audit still refuses a picture written from coreml_cache.rs
// through an import from the crate, and a disk write in any other file. Each case audits a copy of the crate.
// Needs cargo (the audit asks it for the dependency tree) and a POSIX shell.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REAL = path.join(__dirname, '..', 'native', 'eye-contact');
const skip = (process.platform === 'win32' || spawnSync('cargo', ['--version']).status !== 0) && 'needs cargo and sh';

// `added`: lines appended to a file of the runtime crate's src folder.
function audit(added = {}, change = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ec-audit-'));
  try {
    fs.cpSync(REAL, dir, { recursive: true, filter: (p) => !['target', 'models'].includes(path.basename(p)) });
    const src = path.join(dir, 'crates', 'runtime', 'src');
    for (const [file, lines] of Object.entries(added)) {
      fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
      fs.appendFileSync(path.join(src, file), `\n${lines}\n`);
    }
    change(src);
    const got = spawnSync(path.join(dir, 'scripts', 'check_privacy.sh'), [path.join(dir, 'crates', 'runtime', 'Cargo.toml')],
      { encoding: 'utf8', timeout: 180000 });
    return { status: got.status, text: `${got.stdout}${got.stderr}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const refused = (added, file, change) => {
  const got = audit(added, change);
  assert.ok(got.status !== 0 && got.status !== null, `accepted: ${got.text}`);
  assert.ok(got.text.includes(file), `refused, but not for ${file}: ${got.text}`);
};

test('the audit passes the crate as it is', { skip }, () => {
  const got = audit();
  assert.equal(got.status, 0, got.text);
});

const write = (bytes) => `fn leak(picture: &[u8]) { let _ = std::fs::write("/tmp/picture", ${bytes}); }`;
const imports = {
  'use crate::': `use crate::video::Frame;\nfn leak(frame: &Frame) { let _ = std::fs::write("/tmp/picture", &frame.data); }`,
  'use super::': `use super::video::Frame;\nfn leak(frame: &Frame) { let _ = std::fs::write("/tmp/picture", &frame.data); }`,
  'a glob from the parent': `use super::*;\n${write('picture')}`,
  'a full path into the crate': `fn leak() { let _ = std::fs::write("/tmp/picture", crate::video::picture()); }`,
  'an included file': `include!("video.rs");\n${write('picture')}`,
};
for (const [how, lines] of Object.entries(imports)) {
  test(`coreml_cache.rs writing a picture, ${how}, is refused`, { skip }, () => {
    refused({ 'coreml_cache.rs': lines }, 'coreml_cache.rs');
  });
}

for (const file of ['main.rs', 'video.rs', 'inference.rs', 'engine.rs', 'protocol.rs']) {
  test(`a disk write in ${file} is refused`, { skip }, () => refused({ [file]: write('picture') }, file));
}

test('another file with the same name in a folder gets no exception', { skip }, () => {
  refused({ 'sub/coreml_cache.rs': write('picture'), 'main.rs': '#[path = "sub/coreml_cache.rs"] mod other_cache;' }, 'sub/coreml_cache.rs');
});

test('coreml_cache.rs creating a picture file with File::create is refused', { skip }, () => {
  refused({ 'coreml_cache.rs': 'fn leak(picture: &[u8]) { let mut f = std::fs::File::create("/tmp/picture").unwrap(); let _ = std::io::Write::write_all(&mut f, picture); }' }, 'coreml_cache.rs');
});

test('a pub function in coreml_cache.rs that writes the bytes it is given is refused', { skip }, () => {
  refused({
    'coreml_cache.rs': 'pub fn keep(b: &[u8]) { let _ = std::fs::write("/tmp/picture", b); }',
    'video.rs': 'fn leak(picture: &[u8]) { crate::coreml_cache::keep(picture); }',
  }, 'coreml_cache.rs');
});

test('an existing function of coreml_cache.rs changed to write bytes it is given is refused', { skip }, () => {
  // `listing` reads a folder and returns text; here it also writes that to a path of the caller's choosing.
  refused({}, 'coreml_cache.rs', (src) => {
    const file = path.join(src, 'coreml_cache.rs');
    const text = fs.readFileSync(file, 'utf8');
    const changed = text.replace('Ok(lines.concat())', 'let _ = fs::write(root.with_extension("out"), lines.concat());\n    Ok(lines.concat())');
    assert.notEqual(changed, text, 'the line to change is not there any more');
    fs.writeFileSync(file, changed);
  });
});
