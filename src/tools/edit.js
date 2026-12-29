const fs = require('node:fs/promises');
const path = require('node:path');

const ANSI = require('../lib/ansi.js');
const { ID } = require('../util.js');
const Tool = require('./tool.js');

class EditTool extends Tool {
  static ADD_COLOR = 70;
  static REM_COLOR = 160;

  name = 'Edit';
  nounPlural = 'files';
  nounSingular = 'file';
  description = 'Make edits to a text file by replacing old_str with new_str in a file. The strings must differ. If a file doesn\'t exist it will be created.';
  parameters = {
    type: 'object',
    properties: {
      file_path: { type: 'string' },
      old_str: { type: 'string' },
      new_str: { type: 'string' }
    },
    required: [ 'file_path', 'old_str', 'new_str' ]
  };
  
  constructor(props) {
    super(props);
    this.handler = this.handler;
    Object.assign(this, props);
  }

  normalizeFor(args, ctx) {
    if (!args || !args.file_path || !args.old_str || !args.new_str) return null;
    const path = ctx.simplifyPath(args.file_path);
    const segments = path.split(/[\/\\]/).filter(Boolean);
    const pathFields = segments.length > 1 
      ? [...segments.slice(0, -1), segments[segments.length - 1]]
      : [path];
    return [
      ...pathFields,
      args.old_str,
      args.new_str,
    ];
  }

  /* Replay-side twin of handler()'s summary. The live one colors the +/- line
   * counts; whether the file existed is unknowable from the arguments alone, so
   * the replay shows the add count and leaves the removal colored at runtime. */
  replaySummaryFor(args, ctx) {
    const { file_path, old_str, new_str } = args;
    if (!file_path) return '';
    const added = typeof new_str === 'string' ? new_str.split('\n').length : 0;
    const removed = typeof old_str === 'string' ? old_str.split('\n').length : 0;
    return `${ctx.simplifyPath(file_path)} `
      + `${ANSI.fg('-' + removed, EditTool.REM_COLOR)} `
      + `${ANSI.fg('+' + added, EditTool.ADD_COLOR)}`;
  }

  async handler(args, tool) {
    let { file_path, old_str, new_str } = args;
    let temp_path = path.join(tool.temppath, 'edit-' + ID());

    let linesNeg = old_str.split('\n').length;
    let linesPos = new_str.split('\n').length;
    let fileExists = false;
    try {
      await fs.access(file_path, fs.constants.F_OK);
      fileExists = true;
    } catch { /* doesn't exist */ }

    let summary;
    if (fileExists) {
      summary = `${tool.simplifyPath(file_path)} ${ANSI.fg('-' + linesNeg, EditTool.REM_COLOR)} ${ANSI.fg('+' + linesPos, EditTool.ADD_COLOR)}`;
    } else {
      summary = `${tool.simplifyPath(file_path)} ${ANSI.fg('+' + linesPos, EditTool.ADD_COLOR)}`;
    }
    tool.message({ state: 'spin', summary });

    let result;
    try {
      if (fileExists) {
        await fs.copyFile(file_path, temp_path);
        let content = await fs.readFile(temp_path).then(b => b.toString());
        let idx = content.indexOf(old_str);
        if (idx !== -1) {
          // Splice literally: String#replace interprets $-patterns in
          // new_str as capture substitutions and would corrupt the edit.
          content = content.slice(0, idx) + new_str + content.slice(idx + old_str.length);
          await fs.writeFile(temp_path, content);
          await fs.rm(file_path);
          await fs.copyFile(temp_path, file_path);
          await fs.rm(temp_path);
          result = `Edited "${file_path}" successfully.`;
        } else {
          result = `Error: old_str not found in file, must match exactly`;
        }
      } else {
        await fs.writeFile(temp_path, new_str);
        await fs.copyFile(temp_path, file_path);
        await fs.rm(temp_path);
        result = `Created "${file_path}" successfully.`;
      }
    } catch (editErr) {
      if (editErr.code !== 'ENOENT') {
        result = `Error: something went wrong!`;
      } else {
        result = `Error: some or all of the path "${file_path}" doesn't exist!`;
      }
    }

    tool.message({
      state: result.startsWith('Error:') ? 'error' : 'done',
      summary
    });
    return result;
  }

  permissionsFor(args, ctx) {
    const { file_path } = args;
    let path = ctx.simplifyPath(file_path);
    // TODO: Should use node:path to split
    let parents = path.split('/')
      .map((_, i, parts) => parts.slice(0, i+1).join('/'))
      .filter(p => p !== path)
      .map(p => p + '/*')
      .reverse(); // Check most-specific first, not last
    return [{ scope: path, parents }];
  }
}

module.exports = EditTool;