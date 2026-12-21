const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const EditTool = require('../src/tools/edit.js');

test('edit replaces -patterns in new_str literally', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-tool-'));
  const file = path.join(dir, 'a.txt');
  fs.writeFileSync(file, 'price is 5 & more');
  const tool = new EditTool({});
  const result = await tool.run(
    { file_path: file, old_str: '5', new_str: '$& dollars' },
    { temppath: dir, message: () => {} }
  );
  assert.match(result, /successfully/);
  // A String#replace implementation would have expanded $-amp to "5" here.
  assert.equal(fs.readFileSync(file, 'utf8'), 'price is $& dollars & more');
});

test('edit still errors when old_str is not found', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-tool-'));
  const file = path.join(dir, 'b.txt');
  fs.writeFileSync(file, 'hello');
  const tool = new EditTool({});
  const result = await tool.run(
    { file_path: file, old_str: 'nope', new_str: 'yes' },
    { temppath: dir, message: () => {} }
  );
  assert.match(result, /^Error: old_str not found/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
});